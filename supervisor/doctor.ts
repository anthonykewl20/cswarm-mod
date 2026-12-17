// `supervisor-cli doctor [--repo <path>] [--json]`: a $0, offline, sub-500ms health check of the
// install (and, with --repo, of a repository's `.swarm/`). It never touches the network and never
// writes: it reads files, stats mtimes and runs `git` locally. Each check is PASS, WARN or FAIL;
// the command exits 1 only when one FAILs.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'

import { CSWARM_MOD_VERSION } from '../shared/version'
import { describeDependencyRoots, pythonVenvGaps } from './dependency-roots'
import { BOARD_LOG_NAME, boardLockPath, boardLogDir, inspectBoard, isPidAlive, isProcessAlive, newestArchivedBoard, parseLock, UNREADABLE_STORE_CODES } from './board-store'
import { readWriterLock } from './kernel/lock'
import { WRITER_LOCK_FILE } from './kernel/log'
import { lessonsFileDroppedFields, lessonsFileLineErrors, lessonsFileTracked } from './lessons-store'
import { MOD_DEBUG_FILE, readModDebugLog } from './mod-debug-log'
import { inspectTaskPackets } from './packet-store'
import { inspectProofLedger } from './proof-ledger'
import { CswarmError, PLUGIN_ROOT, POLICY_PATH, git, loadPolicy, messageOf, resolveRepoRoot } from './support'
import { auditDevopsFiles, optionalLinters } from './workflow-audit'

export type DoctorStatus = 'PASS' | 'WARN' | 'FAIL'
/** `issues`: further problems of the same check, each reported on its own line (v0.1.16). */
export type DoctorCheck = { id: string; status: DoctorStatus; detail: string; issues?: string[] }
export type DoctorReport = { ok: boolean; status: DoctorStatus; version: string; plugin_root: string; repo?: string; checks: DoctorCheck[]; elapsed_ms: number }

/** The bundles `npm run build` writes (scripts/build.mjs). */
export const DIST_BUNDLES = ['supervisor-cli', 'measure-task', 'plan-waves', 'analyze-telemetry', 'promote-failure-to-eval', 'e2e-smoke', 'harvest-telemetry', 'code-review-check', 'property-check', 'verify-row-runner'] as const
/** Shipped in the npm package; the rest are contributor-only and only checked when present. */
const SHIPPED_BUNDLES: ReadonlySet<string> = new Set(['supervisor-cli', 'measure-task', 'plan-waves', 'analyze-telemetry', 'promote-failure-to-eval', 'e2e-smoke', 'harvest-telemetry', 'property-check', 'verify-row-runner'])
export const MIN_NODE_MAJOR = 24
export const MIN_GIT: readonly [number, number] = [2, 38]

const pass = (id: string, detail: string): DoctorCheck => ({ id, status: 'PASS', detail })
const warn = (id: string, detail: string): DoctorCheck => ({ id, status: 'WARN', detail })
const fail = (id: string, detail: string): DoctorCheck => ({ id, status: 'FAIL', detail })

function newestSourceMtime(root: string): { mtime: number; file: string } | undefined {
  let newest: { mtime: number; file: string } | undefined
  for (const dir of ['supervisor', 'shared']) {
    let names: string[]
    try {
      names = readdirSync(join(root, dir))
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('.ts')) continue
      try {
        const mtime = statSync(join(root, dir, name)).mtimeMs
        if (newest === undefined || mtime > newest.mtime) newest = { mtime, file: `${dir}/${name}` }
      } catch {
        // Raced away.
      }
    }
  }
  return newest
}

/** v0.1.17: the source trees whose content dist/.build-meta.json pins (only those present are compared). */
export const BUILD_META_DIRS = ['supervisor', 'shared', 'hooks'] as const
export const BUILD_META_FILE = '.build-meta.json'

/**
 * sha256 of one source tree's `*.ts` / `*.tsx` files (recursive, sorted, `path\0bytes\0` each), or
 * undefined when the tree is absent. scripts/build.mjs computes the same digest (spec-pinned).
 */
export function sourceTreeDigest(root: string, dir: string): string | undefined {
  const files: string[] = []
  const walk = (rel: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const child = `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(child)
      else if (entry.isFile() && /\.tsx?$/.test(entry.name)) files.push(child)
    }
  }
  if (!existsSync(join(root, dir))) return undefined
  walk(dir)
  const hash = createHash('sha256')
  for (const file of files.sort()) hash.update(`${file}\0`).update(readFileSync(join(root, file))).update('\0')
  return hash.digest('hex')
}

/** The build's pinned digests matched against the trees present: fresh, stale (which tree) or unknown (no meta). */
export function buildMetaFreshness(root: string): { state: 'fresh' | 'unknown' } | { state: 'stale'; dir: string } {
  let meta: { sources?: Record<string, unknown> }
  try {
    meta = JSON.parse(readFileSync(join(root, 'dist', BUILD_META_FILE), 'utf8')) as { sources?: Record<string, unknown> }
  } catch {
    return { state: 'unknown' }
  }
  if (typeof meta.sources !== 'object' || meta.sources === null) return { state: 'unknown' }
  let compared = 0
  for (const dir of BUILD_META_DIRS) {
    const now = sourceTreeDigest(root, dir)
    if (now === undefined) continue
    if (meta.sources[dir] !== now) return { state: 'stale', dir }
    compared++
  }
  return compared === 0 ? { state: 'unknown' } : { state: 'fresh' }
}

/**
 * dist/*.mjs exist and are fresh: v0.1.17 trusts dist/.build-meta.json's source digests when present
 * (a copied plugin cache has arbitrary mtimes), else every bundle is newer than supervisor/*.ts and shared/*.ts.
 */
export function checkDist(root: string = PLUGIN_ROOT): DoctorCheck {
  const missing: string[] = []
  let oldest: { mtime: number; name: string } | undefined
  for (const name of DIST_BUNDLES) {
    const file = join(root, 'dist', `${name}.mjs`)
    let mtime: number
    try {
      mtime = statSync(file).mtimeMs
    } catch {
      if (SHIPPED_BUNDLES.has(name) || existsSync(join(root, 'supervisor', 'code-review-check.ts'))) missing.push(`dist/${name}.mjs`)
      continue
    }
    if (oldest === undefined || mtime < oldest.mtime) oldest = { mtime, name }
  }
  if (missing.length > 0) return fail('dist', `${missing.join(', ')} missing. Run npm run build in ${root}`)
  const meta = buildMetaFreshness(root)
  if (meta.state === 'fresh') return pass('dist', `bundles match the source digests in dist/${BUILD_META_FILE}`)
  if (meta.state === 'stale') return warn('dist', `${meta.dir}/ changed since the build (dist/${BUILD_META_FILE}). Run npm run build in ${root}`)
  const source = newestSourceMtime(root)
  if (source === undefined || oldest === undefined) return pass('dist', `${DIST_BUNDLES.length} bundle(s) present (no sources to compare)`)
  if (oldest.mtime < source.mtime) return warn('dist', `dist/${oldest.name}.mjs is older than ${source.file}. Run npm run build in ${root}`)
  return pass('dist', 'bundles newer than supervisor/*.ts and shared/*.ts')
}

export function checkNodeVersion(version: string = process.versions.node): DoctorCheck {
  const major = Number(version.split('.')[0])
  return major >= MIN_NODE_MAJOR ? pass('node', `node ${version}`) : fail('node', `node ${version}; cswarm needs >= ${MIN_NODE_MAJOR}`)
}

export function parseGitVersion(text: string): [number, number] | undefined {
  const match = /git version (\d+)\.(\d+)/.exec(text)
  return match === null ? undefined : [Number(match[1]), Number(match[2])]
}

export function checkGitVersion(versionText?: string): DoctorCheck {
  let text = versionText
  if (text === undefined) {
    const run = git(process.cwd(), ['--version'])
    if (run.status !== 0) return fail('git', 'git is not runnable')
    text = run.stdout.toString('utf8').trim()
  }
  const parsed = parseGitVersion(text)
  if (parsed === undefined) return fail('git', `cannot parse ${JSON.stringify(text.slice(0, 60))}`)
  const ok = parsed[0] > MIN_GIT[0] || (parsed[0] === MIN_GIT[0] && parsed[1] >= MIN_GIT[1])
  return ok ? pass('git', `git ${parsed.join('.')}`) : fail('git', `git ${parsed.join('.')}; cswarm needs >= ${MIN_GIT.join('.')} (worktree and merge-tree features)`)
}

function jsonVersion(path: string): string | undefined {
  try {
    const value = (JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown }).version
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

/** package.json, .claude-plugin/plugin.json and the bundled constant agree. */
export function checkVersions(root: string = PLUGIN_ROOT): DoctorCheck {
  const pkg = jsonVersion(join(root, 'package.json'))
  const plugin = jsonVersion(join(root, '.claude-plugin', 'plugin.json'))
  if (pkg === CSWARM_MOD_VERSION && plugin === CSWARM_MOD_VERSION) return pass('version', `${CSWARM_MOD_VERSION} (package.json, plugin.json, CLI)`)
  return fail('version', `CLI ${CSWARM_MOD_VERSION}, package.json ${pkg ?? 'unreadable'}, plugin.json ${plugin ?? 'unreadable'}: reinstall or rebuild`)
}

/** Which measurement mode planning will use: exact count_tokens needs ANTHROPIC_API_KEY (not called here). */
export function checkMeasurement(env: NodeJS.ProcessEnv = process.env): DoctorCheck {
  return (env.ANTHROPIC_API_KEY ?? '') !== ''
    ? pass('measurement', 'count_tokens (ANTHROPIC_API_KEY set; not called)')
    : pass('measurement', 'pessimistic_fallback (ANTHROPIC_API_KEY not set): bytes-based upper bounds')
}

export function checkPolicyHash(path: string = POLICY_PATH): DoctorCheck {
  try {
    const loaded = loadPolicy(path)
    return /^[0-9a-f]{64}$/.test(loaded.policyHash) ? pass('policy', `budget policy valid, policy_hash ${loaded.policyHash.slice(0, 12)}…`) : fail('policy', 'policy hash is malformed')
  } catch (error) {
    return fail('policy', messageOf(error))
  }
}

/** Manifests and repo-local bin dirs a verify_cmd can rely on. */
export function detectToolchains(repoRoot: string): string[] {
  const out: string[] = []
  const has = (path: string) => existsSync(join(repoRoot, path))
  if (has('package.json')) out.push(has('node_modules/.bin') ? 'node (node_modules/.bin)' : 'node (no node_modules)')
  if (has('composer.json')) out.push(has('vendor/bin') ? 'php (vendor/bin)' : 'php (no vendor)')
  if (has('go.mod')) out.push('go')
  if (has('pyproject.toml') || has('requirements.txt') || has('setup.py')) out.push('python')
  if (has('Cargo.toml')) out.push('rust')
  // Monorepo / polyglot sub-packages (depth 1..3) whose installed trees worktrees borrow.
  try {
    const nested = describeDependencyRoots(repoRoot).filter(line => line.includes('/'))
    if (nested.length > 0) out.push(`sub-package deps: ${nested.join('; ')}`)
  } catch {
    // Discovery is best effort.
  }
  return out
}

/**
 * `.swarm/lessons.jsonl`: untracked by git (a committed store is never injected), and every content
 * line a valid closed-template lesson (INVALID_REPO_LESSONS). Both problems are reported when both hold.
 */
export function checkLessons(root: string): DoctorCheck {
  const problems: string[] = []
  if (lessonsFileTracked(root)) problems.push('.swarm/lessons.jsonl is tracked by git: it is never injected; untrack it')
  let bad: { line: number; errors: string[] }[] = []
  try {
    bad = lessonsFileLineErrors(root)
  } catch (error) {
    problems.push(`INVALID_REPO_LESSONS: .swarm/lessons.jsonl is unreadable: ${messageOf(error)}`)
  }
  if (bad.length > 0) {
    const first = bad[0] as { line: number; errors: string[] }
    const lines = bad.length === 1 ? `line ${first.line}` : `lines ${bad.slice(0, 6).map(item => item.line).join(', ')}${bad.length > 6 ? ', …' : ''}`
    const why = bad.length === 1 ? `is invalid (${first.errors[0] ?? 'invalid'}); it is never injected. Fix or delete it` : `are invalid (line ${first.line}: ${first.errors[0] ?? 'invalid'}); they are never injected. Fix or delete them`
    problems.push(`INVALID_REPO_LESSONS: ${lines} of .swarm/lessons.jsonl ${why}`)
  }
  // #206: a line with a field this version does not know loads without it (the next recorded lesson rewrites it).
  let dropped: { line: number; dropped: string[] }[] = []
  try {
    dropped = lessonsFileDroppedFields(root)
  } catch {
    // Unreadable: named above.
  }
  if (dropped.length > 0) problems.push(unknownFieldsIssue(`.swarm/lessons.jsonl ${dropped.length === 1 ? 'line' : 'lines'} ${dropped.map(item => item.line).join(', ')}`, dropped.flatMap(item => item.dropped), 'dropped at the next recorded lesson'))
  if (problems.length === 0) return pass('lessons', 'lessons store untracked, every line valid')
  const [detail, ...issues] = problems as [string, ...string[]]
  return { id: 'lessons', status: 'WARN', detail, ...(issues.length > 0 ? { issues } : {}) }
}

/** #206: one line naming what a store's tolerant read dropped (at most 6 fields) and when it is gone. */
function unknownFieldsIssue(what: string, fields: readonly string[], fate: string): string {
  const shown = `${fields.slice(0, 6).join(', ')}${fields.length > 6 ? ', …' : ''}`
  return `${what} load(s) only by ignoring ${fields.length} unknown field(s) (${shown}); ${fate}`
}

/**
 * #206: the task packets read as the spawn gate reads them (no receipt check, never written). Only
 * when they load by dropping fields this version does not know (WARN); an unreadable or invalid
 * file is refused where it is loaded, as before.
 */
export function checkTaskPackets(root: string): DoctorCheck | undefined {
  let read: ReturnType<typeof inspectTaskPackets>
  try {
    read = inspectTaskPackets(root)
  } catch {
    return undefined
  }
  if (read === undefined || read.dropped.length === 0) return undefined
  return warn('task_packets', unknownFieldsIssue('the task packets', read.dropped, 'dropped at the next packet write'))
}

/**
 * #206: the newest archived board, read as the TUI reads it. Only when it loads by dropping fields
 * this version does not know (WARN), until the next run is archived.
 */
export function checkArchivedBoard(root: string): DoctorCheck | undefined {
  let archived: ReturnType<typeof newestArchivedBoard>
  try {
    archived = newestArchivedBoard(root)
  } catch {
    return undefined
  }
  if (archived === undefined || archived.dropped.length === 0) return undefined
  return warn('archived_board', unknownFieldsIssue(`${archived.archive_dir}/board.json`, archived.dropped, 'shown until the next run is archived'))
}

/**
 * v0.1.16, informational and always PASS: the gh CLI (gh_read) and the optional actionlint / zizmor
 * linters on PATH, and the $0 workflow audit of the repo's .github/ (`audit-workflows` for detail).
 */
export function checkDevopsTools(root: string, pathEnv = process.env.PATH ?? ''): DoctorCheck {
  const tools = optionalLinters(pathEnv)
  const mark = (on: boolean) => (on ? 'yes' : 'no')
  let audit = ''
  try {
    const report = auditDevopsFiles(root, undefined, { touched: false, linters: false })
    if (report.files.length > 0) audit = ` · audit: ${report.files.length} file(s), ${report.blocking} blocking`
  } catch (error) {
    audit = ` · audit unreadable: ${messageOf(error).slice(0, 40)}`
  }
  return pass('devops_tools', `gh ${mark(tools.gh)} · actionlint ${mark(tools.actionlint)} · zizmor ${mark(tools.zizmor)} (optional)${audit}`)
}

/** #103: a Mod error newer than this WARNs; older ones only count in the totals (the log never resets). */
export const MOD_DEBUG_WARN_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * #103: the Mod's swallowed errors (`.swarm/mod-debug.json`), or undefined when the Mod never logged
 * one. The detail names every all-time counter; it WARNs only while the newest logged line is less
 * than MOD_DEBUG_WARN_WINDOW_MS old, with that line as its issue, so an old error stops warning.
 */
export function checkModDebug(root: string, nowMs: number = Date.now()): DoctorCheck | undefined {
  let log: ReturnType<typeof readModDebugLog>
  try {
    log = readModDebugLog(root)
  } catch (error) {
    return warn('mod_debug', `.swarm/${MOD_DEBUG_FILE} is unreadable: ${messageOf(error)}`)
  }
  if (log === null) return undefined
  const { dropped_event, failed_wakeup, reattach_error, mod_error } = log.counters
  const detail = `Mod errors since the log began: ${dropped_event} dropped event(s), ${failed_wakeup} failed wake-up(s), ${reattach_error} reattach error(s), ${mod_error} other (.swarm/${MOD_DEBUG_FILE})`
  const last = log.lines[log.lines.length - 1]
  const lastMs = last === undefined ? Number.NaN : Date.parse(last.at)
  if (last === undefined || !(nowMs - lastMs < MOD_DEBUG_WARN_WINDOW_MS)) return pass('mod_debug', `${detail}; none in the last 24h`)
  return { ...warn('mod_debug', `${detail}; the newest is under 24h old`), issues: [`newest ${last.kind} at ${last.at}: ${last.text.slice(0, 200)}`] }
}

/** The holder a lock file names, judged by pid and (Linux) start ticks: a reused pid reads as dead. */
function lockHolder(pid: number, startTicks: number | undefined): string {
  if (isProcessAlive(pid, startTicks)) return 'live'
  return startTicks !== undefined && isPidAlive(pid) ? 'reused' : 'dead'
}

/**
 * #14 (audit L2): `.swarm/board.json.lock` judged as its writers judge it, by pid and start ticks,
 * so a lock whose pid now belongs to another process is stale, not held.
 */
export function checkBoardLock(root: string): DoctorCheck {
  const lock = boardLockPath(root)
  if (!existsSync(lock)) return pass('board_lock', 'no board lock')
  let record: ReturnType<typeof parseLock>
  try {
    record = parseLock(readFileSync(lock, 'utf8'))
  } catch {
    record = undefined
  }
  if (record === undefined) return warn('board_lock', 'board.json.lock is unreadable; it is broken once 30s old')
  const holder = lockHolder(record.pid, record.start_ticks)
  if (holder === 'live') return pass('board_lock', `board.json.lock held by live pid ${record.pid}`)
  if (holder === 'reused') return warn('board_lock', `stale board.json.lock: pid ${record.pid} now names another process (start ticks differ); the next writer breaks it`)
  return warn('board_lock', `stale board.json.lock: pid ${record.pid} is dead; the next writer breaks it`)
}

/** #14 (audit L2): the board log's writer lock (`.swarm/milestones/_board/writer.lock`), when one is left. */
export function checkWriterLock(root: string): DoctorCheck | undefined {
  const path = join(boardLogDir(root), WRITER_LOCK_FILE)
  if (!existsSync(path)) return undefined
  const record = readWriterLock(path)
  if (record === undefined) return warn('writer_lock', `${BOARD_LOG_NAME}/${WRITER_LOCK_FILE} is unreadable; it is broken once 30s old`)
  const holder = lockHolder(record.pid, record.start_ticks)
  if (holder === 'live') return pass('writer_lock', `${BOARD_LOG_NAME}/${WRITER_LOCK_FILE} held by live pid ${record.pid}`)
  return warn('writer_lock', `stale ${BOARD_LOG_NAME}/${WRITER_LOCK_FILE}: pid ${record.pid} ${holder === 'reused' ? 'now names another process' : 'is dead'}; the next writer breaks it`)
}

/**
 * #14 (audit F32): the store validated as the supervisor reads it (board log, board.json, schema,
 * anchor hash), never written. FAIL when it cannot be read, naming `reset --force`; WARN when it
 * loads only by dropping fields this version does not know.
 */
export function checkStore(root: string): DoctorCheck {
  let read: ReturnType<typeof inspectBoard>
  try {
    read = inspectBoard(root)
  } catch (error) {
    const known = error instanceof CswarmError ? error : undefined
    const fix = known !== undefined && UNREADABLE_STORE_CODES.has(known.code) ? `supervisor-cli reset --repo ${root} --force moves it to .swarm/quarantine/` : 'check that .swarm/ is readable'
    const check = fail('board', `${known?.code ?? 'IO_ERROR'}: the store is unreadable: ${known?.headline ?? messageOf(error)}. Fix: ${fix}`)
    // The first validation errors, each on its own line.
    const errors = Array.isArray(known?.details) ? (known.details as unknown[]).slice(0, 6).map(String) : []
    return errors.length > 0 ? { ...check, issues: errors } : check
  }
  if (read === undefined) return pass('board', 'no board (idle)')
  const summary = `${read.board.mission.mission_id}: ${read.board.status}`
  if (read.dropped.length === 0) return pass('board', `${summary}; store valid`)
  return { ...warn('board', `${summary}; it loads only by ignoring ${read.dropped.length} unknown field(s), dropped at the next write`), issues: read.dropped.slice(0, 6) }
}

/**
 * #243: the proof ledger, read as loadProofLedger reads it (never written). Only when it loads by
 * dropping fields this version does not know (WARN); a ledger that is invalid even without them is
 * ignored and started afresh where it is loaded, as before.
 */
export function checkProofLedger(root: string): DoctorCheck | undefined {
  let read: ReturnType<typeof inspectProofLedger>
  try {
    read = inspectProofLedger(root)
  } catch {
    return undefined
  }
  if (read === undefined || read.errors.length > 0 || read.dropped.length === 0) return undefined
  return warn('proof_ledger', unknownFieldsIssue('.swarm/proof-ledger.json', read.dropped, 'dropped at the next ledger write'))
}

function repoChecks(repo: string): DoctorCheck[] {
  let root: string
  try {
    root = resolveRepoRoot(repo)
  } catch (error) {
    return [fail('repo', messageOf(error))]
  }
  const checks: DoctorCheck[] = [pass('repo', `git repository at ${root}`), checkBoardLock(root)]
  const writerLock = checkWriterLock(root)
  if (writerLock !== undefined) checks.push(writerLock)
  checks.push(checkStore(root))
  // #206: only when a store loads by dropping unknown fields, so a repo without one reads as before.
  for (const check of [checkTaskPackets(root), checkArchivedBoard(root), checkProofLedger(root)]) if (check !== undefined) checks.push(check)
  checks.push(checkLessons(root))
  const toolchains = detectToolchains(root)
  checks.push(toolchains.length > 0 ? pass('toolchains', toolchains.join(', ')) : warn('toolchains', 'no package.json, composer.json, go.mod, pyproject.toml or Cargo.toml at the root'))
  // v0.1.18: only when there is a gap, so a repo without one reads as before.
  try {
    const [first, ...rest] = pythonVenvGaps(root)
    if (first !== undefined) checks.push({ ...warn('python_venv', first), ...(rest.length > 0 ? { issues: rest } : {}) })
  } catch {
    // Discovery is best effort.
  }
  checks.push(checkDevopsTools(root))
  // #103: only once the Mod has logged, so a repo without a log reads as before.
  const modDebug = checkModDebug(root)
  if (modDebug !== undefined) checks.push(modDebug)
  return checks
}

export function runDoctor(options: { repo?: string; now?: () => number } = {}): DoctorReport {
  const now = options.now ?? (() => performance.now())
  const started = now()
  const checks = [checkDist(), checkNodeVersion(), checkGitVersion(), checkVersions(), checkMeasurement(), checkPolicyHash(), ...(options.repo === undefined ? [] : repoChecks(options.repo))]
  const status: DoctorStatus = checks.some(check => check.status === 'FAIL') ? 'FAIL' : checks.some(check => check.status === 'WARN') ? 'WARN' : 'PASS'
  return {
    ok: status !== 'FAIL',
    status,
    version: CSWARM_MOD_VERSION,
    plugin_root: PLUGIN_ROOT,
    ...(options.repo === undefined ? {} : { repo: options.repo }),
    checks,
    elapsed_ms: Math.max(0, Math.round(now() - started)),
  }
}

/** Human text: one line per check. */
export function formatDoctorText(report: DoctorReport): string {
  return [
    `cswarm doctor ${report.version}: ${report.status} (${report.elapsed_ms} ms)`,
    ...report.checks.flatMap(check => [`  ${check.status.padEnd(4)} ${check.id}: ${check.detail}`, ...(check.issues ?? []).map(issue => `  ${check.status.padEnd(4)} ${check.id}: ${issue}`)]),
  ].join('\n')
}

/**
 * No /swarm-doctor reply line is wider than this, the host's `cswarm-mod: ` prefix included. Claude
 * Code indents a command's reply by 5 columns (`  ⎿  `), so 88 + 5 = 93 fits a 96-column terminal.
 */
export const DOCTOR_LINE_MAX = 88
/** What Claude Code draws before a command's first line. */
const HOST_PREFIX = 'cswarm-mod: '

/** `lead` + `text` word-wrapped at `width`; continuation lines start with `indent`. A too-long word is split. */
function wrapAt(lead: string, text: string, width: number, indent: string): string[] {
  const out: string[] = []
  let line = lead
  let fresh = true
  for (let word of text.replace(/\s+/g, ' ').trim().split(' ')) {
    while (word !== '') {
      const join = fresh ? line : `${line} `
      if (join.length + word.length <= width) {
        line = join + word
        fresh = false
        word = ''
      } else if (!fresh) {
        out.push(line)
        line = indent
        fresh = true
      } else {
        const room = Math.max(1, width - line.length)
        out.push(line + word.slice(0, room))
        word = word.slice(room)
        line = indent
      }
    }
  }
  if (!fresh) out.push(line)
  return out
}

/**
 * The Mod's reply (FEAT-38; v0.1.16 native copy). PASS is one line: `Swarm doctor passed (12/12
 * checks, 11 ms)`. WARN and FAIL: `Swarm doctor found 2 issues (10/12 passed, 12 ms)`, then every
 * problem of every non-passing check on its own indented line (FAILs first, `✗`; then WARNs, `⚠`),
 * wrapped so no line passes DOCTOR_LINE_MAX columns with the host prefix.
 */
export function formatDoctorLine(report: DoctorReport): string {
  const bad = report.checks.filter(check => check.status !== 'PASS')
  const total = report.checks.length
  if (bad.length === 0) return `Swarm doctor passed (${total}/${total} checks, ${report.elapsed_ms} ms)`
  const ordered = [...bad.filter(check => check.status === 'FAIL'), ...bad.filter(check => check.status !== 'FAIL')]
  const items = ordered.flatMap(check => [check.detail, ...(check.issues ?? [])].map(detail => ({ mark: check.status === 'FAIL' ? '✗' : '⚠', text: `${check.id}: ${detail}` })))
  const first = `Swarm doctor found ${items.length} issue${items.length === 1 ? '' : 's'} (${total - bad.length}/${total} passed, ${report.elapsed_ms} ms)`
  const lines = [HOST_PREFIX.length + first.length <= DOCTOR_LINE_MAX ? first : `Swarm doctor found ${items.length} issue${items.length === 1 ? '' : 's'}`]
  for (const item of items) lines.push(...wrapAt(`  ${item.mark} `, item.text, DOCTOR_LINE_MAX, '    '))
  return lines.join('\n')
}
