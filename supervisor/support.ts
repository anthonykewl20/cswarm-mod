// Node-only helpers shared by measure-task and plan-waves: errors, hashing, atomic writes,
// `.swarm/` hygiene, the budget policy and git.
import { spawnSync } from 'node:child_process'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, closeSync, constants as fsConstants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { canonicalJson } from '../shared/canonical'
import { canonicalEditSlices } from '../shared/edit-slices'
import { ErrorClass, classify, classifyCode } from '../shared/errors'
import type { EditSlices } from '../shared/edit-slices'
import { plainCopy, safeStringify, thrownText } from '../shared/safe-json'
import { validateBudgetPolicy } from '../shared/schemas'
import type { BudgetPolicy } from '../shared/schemas'

/** How many field errors a message carries inline (the rest are counted). */
const DETAIL_LINES_IN_MESSAGE = 3

/** How many lines a list of structured details (issues, objects) carries inline. */
const DETAIL_BULLETS_IN_MESSAGE = 12
const DETAIL_JSON_MAX_CHARS = 240

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
const isIssue = (value: unknown): value is { code: string; message: string; task_id?: unknown } =>
  typeof value === 'object' && value !== null && typeof (value as { code?: unknown }).code === 'string' && typeof (value as { message?: unknown }).message === 'string'

const compactJson = (value: unknown): string => safeStringify(value, DETAIL_JSON_MAX_CHARS)

/**
 * One detail, one line (v0.1.16 audit: never "[object Object]"): an issue {code, message, task_id?}
 * as `T1: CODE: message`, a list as `a; b`, any other object as compact JSON.
 */
export function formatErrorDetail(item: unknown): string {
  try {
    return formatDetail(item)
  } catch {
    return '[unserializable]'
  }
}

function formatDetail(item: unknown): string {
  if (typeof item === 'string') return oneLine(item)
  if (isIssue(item)) {
    const task = typeof item.task_id === 'string' && item.task_id !== '' ? item.task_id : undefined
    const message = oneLine(task !== undefined && item.message.startsWith(`${task}: `) ? item.message.slice(task.length + 2) : item.message)
    return `${task === undefined ? '' : `${task}: `}${item.code}: ${message}`
  }
  if (Array.isArray(item)) return item.map(formatErrorDetail).filter(text => text !== '').join('; ')
  if (item instanceof Error) return oneLine(thrownText(item))
  if (typeof item === 'object' && item !== null) return compactJson(item)
  return item === undefined || item === null ? '' : oneLine(thrownText(item))
}

/**
 * Details for a message; '' when there is none. A validator's string list stays `a: x; b: y (+2
 * more)`; a list holding issues or objects becomes bulleted lines (`\n- T1: CODE: message`),
 * leaving out an issue `headline` already carries; a lone object renders as one line.
 */
export function formatErrorDetails(details: unknown, headline = '', max = DETAIL_BULLETS_IN_MESSAGE): string {
  try {
    return formatDetailList(details, headline, max)
  } catch {
    return '[unserializable]'
  }
}

function formatDetailList(details: unknown, headline: string, max: number): string {
  if (details === undefined || details === null) return ''
  if (!Array.isArray(details)) return isIssue(details) && headline.includes(details.message) ? '' : formatErrorDetail(details)
  const items = details.filter(item => item !== undefined && item !== null)
  if (items.every(item => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')) {
    const list = items.map(formatErrorDetail).filter(item => item !== '')
    if (list.length === 0) return ''
    const shown = list.slice(0, DETAIL_LINES_IN_MESSAGE).join('; ')
    return list.length > DETAIL_LINES_IN_MESSAGE ? `${shown} (+${list.length - DETAIL_LINES_IN_MESSAGE} more)` : shown
  }
  const lines = items
    .filter(item => !(isIssue(item) && headline.includes(oneLine(item.message))))
    .map(formatErrorDetail)
    .filter(line => line !== '' && !headline.includes(line))
  if (lines.length === 0) return ''
  const shown = lines.slice(0, max).map(line => `\n- ${line}`).join('')
  return lines.length > max ? `${shown}\n- (+${lines.length - max} more)` : shown
}

/** `message: detail`, or `message:` + bulleted lines; the message alone when it already carries the details. */
function withDetails(message: string, details: unknown): string {
  const detail = formatErrorDetails(details, message)
  if (detail === '' || message.includes(detail)) return message
  return detail.startsWith('\n') ? `${message}:${detail}` : `${message}: ${detail}`
}

/**
 * A fail-closed refusal with a stable machine-readable code. When `details` is a non-empty list
 * of validator errors, the message carries them (`refusing to write an invalid board:
 * $.tasks["T1"].current_action: ...`), so no catch block that keeps only the message loses why.
 */
export class CswarmError extends Error {
  readonly code: string
  readonly details: unknown
  /** The message without the appended details. */
  readonly headline: string
  /** v0.2 (§3.3): the failure class of `code` (shared/errors), refined by the message for wrapper codes such as GIT_FAILED. */
  readonly class: ErrorClass

  constructor(code: string, message: string, details?: unknown) {
    super(withDetails(message, details))
    this.name = 'CswarmError'
    this.code = code
    this.details = details
    this.headline = message
    this.class = classifyCode(code, message).class
  }
}

export function errorJson(error: unknown): string {
  try {
    return errorJsonOf(error)
  } catch {
    return canonicalJson({ ok: false, error: { code: 'INTERNAL_ERROR', message: '[unserializable]' } })
  }
}

function errorJsonOf(error: unknown): string {
  if (error instanceof CswarmError) {
    const details = plainCopy(error.details)
    return canonicalJson({ ok: false, error: { code: error.code, message: thrownText(error), ...(details === undefined ? {} : { details }) } })
  }
  return canonicalJson({ ok: false, error: { code: 'INTERNAL_ERROR', message: thrownText(error) } })
}

/** Resolved against this file (dist/ or supervisor/), never the cwd. */
export const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const POLICY_PATH = join(PLUGIN_ROOT, 'skills', 'task-budgeting', 'config', 'budget-policy.json')
export const EXECUTION_PLAN_TEMPLATE_PATH = join(PLUGIN_ROOT, 'skills', 'board-orchestration', 'templates', 'execution-plan.md')

/** v0.1.16: the receipt's spec_card_sha256: sha256 hex of canonicalJson(card), or "none" when the task has no card. */
export function specCardSha256(card: unknown): string {
  return card === undefined ? 'none' : sha256Hex(canonicalJson(card))
}

/**
 * v0.1.17: the receipt's edit_slices_sha256: sha256 hex of the canonical slices (paths sorted,
 * raw windows merged, labels dropped), or undefined for an unsliced task. Any widening, narrowing
 * or removal after measurement changes it.
 */
export function editSlicesSha256(slices: unknown): string | undefined {
  if (slices === undefined) return undefined
  return sha256Hex(canonicalJson(canonicalEditSlices(slices as EditSlices)))
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export function hmacSha256Hex(keyHex: string, data: string): string {
  return createHmac('sha256', Buffer.from(keyHex, 'hex')).update(data, 'utf8').digest('hex')
}

/** Constant-time comparison of two lowercase hex digests. */
export function hexDigestsEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/.test(a) || !/^[0-9a-f]+$/.test(b) || a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

export type LoadedPolicy = { policy: BudgetPolicy; policyHash: string; path: string }

export function loadPolicy(path: string = POLICY_PATH): LoadedPolicy {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new CswarmError('INVALID_POLICY', `cannot read budget policy ${path}: ${messageOf(error)}`)
  }
  const verdict = validateBudgetPolicy(parsed)
  if (!verdict.ok) throw new CswarmError('INVALID_POLICY', `budget policy ${path} is invalid`, verdict.errors)
  return { policy: verdict.value, policyHash: sha256Hex(canonicalJson(verdict.value)), path }
}

/**
 * The first `max` bytes of a regular file, reading no more than that: a multi-GB file costs one
 * small buffer, not its whole size. Throws when the path cannot be opened or is not a regular file.
 */
export function readFilePrefix(path: string, max: number): Buffer {
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`)
    const buffer = Buffer.alloc(Math.max(0, max))
    let got = 0
    while (got < buffer.length) {
      const n = readSync(fd, buffer, got, buffer.length - got, got)
      if (n === 0) break
      got += n
    }
    return buffer.subarray(0, got)
  } finally {
    closeSync(fd)
  }
}

export function readJsonFile(path: string, code: string, what: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new CswarmError(code, `cannot read ${what} ${path}: ${messageOf(error)}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new CswarmError(code, `${what} ${path} is not valid JSON: ${messageOf(error)}`)
  }
}

/** An error's message; validator details an error carries are appended when its message lacks them. */
/** One POSIX shell word: `text` single-quoted, so `$`, backticks, `!` and spaces stay literal. */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

export function messageOf(error: unknown): string {
  try {
    return messageText(error)
  } catch {
    return '[unserializable]'
  }
}

function messageText(error: unknown): string {
  if (!(error instanceof Error)) return thrownText(error)
  return withDetails(thrownText(error), (error as { details?: unknown }).details)
}

/**
 * A subscription usage window in an SDK error or result text (usage limit, 5-hour limit): classify decides.
 * A 429, 529 or overloaded error is TRANSIENT instead and is retried by the model-run activity (#19).
 */
export function isUsageWindowText(text: string | undefined | null): boolean {
  return typeof text === 'string' && text !== '' && classify(text).class === ErrorClass.USAGE_WINDOW
}

/** The BLOCKED reason an agent run that hit a usage window ends with: actionable, the cause kept, one line. */
export function rateLimitReason(runId: string, detail: string | undefined): string {
  const cause = (detail ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
  return `RATE_LIMITED: ${runId} hit a model rate/usage limit${cause === '' ? '' : ` (${cause})`}; partial diffs are kept in .swarm/logs. Wait for the limit to reset, then /swarm-reset and approve the mission again`
}

export function errnoOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

function tempPathFor(target: string): string {
  return join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
}

/** Writes through an exclusive temp file in the same directory, then renames over the target. */
export function writeFileAtomic(target: string, data: string, mode = 0o600): void {
  const temp = tempPathFor(target)
  try {
    writeFileSync(temp, data, { flag: 'wx', mode })
    renameSync(temp, target)
  } catch (error) {
    safeUnlink(temp)
    throw error
  }
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // Already gone.
  }
}

export type SwarmDir = { dir: string; receiptKeyHex: string; createdKey: boolean }

const RECEIPT_KEY = /^[0-9a-f]{64}$/

/**
 * Creates `<repo>/.swarm/` (0700) with a `.gitignore` of `*` so nothing in it reaches
 * `git status`, and a 32-byte random HMAC key in `.swarm/receipt.key` (0600). The key is
 * published with an exclusive hard link from a private temp file, so concurrent callers never
 * clobber a key another one already wrote: the loser reads the winner's key.
 */
export function ensureSwarmDir(repoRoot: string): SwarmDir {
  const dir = ensureSwarmRoot(repoRoot)

  const keyPath = join(dir, 'receipt.key')
  let createdKey = false
  const existing = tryReadKey(keyPath)
  if (existing === undefined) {
    const temp = tempPathFor(keyPath)
    try {
      writeFileSync(temp, `${randomBytes(32).toString('hex')}\n`, { flag: 'wx', mode: 0o600 })
      try {
        linkSync(temp, keyPath)
        createdKey = true
      } catch (error) {
        if (errnoOf(error) !== 'EEXIST') throw new CswarmError('IO_ERROR', `cannot publish ${keyPath}: ${messageOf(error)}`)
      }
    } finally {
      safeUnlink(temp)
    }
  }
  return { dir, receiptKeyHex: readReceiptKey(repoRoot), createdKey }
}

/**
 * Creates `<repo>/.swarm/` (0700, never a symlink) with a `.gitignore` of `*`, and nothing else:
 * no receipt key. Returns the directory.
 */
export function ensureSwarmRoot(repoRoot: string): string {
  const dir = join(repoRoot, '.swarm')
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch (error) {
    if (errnoOf(error) !== 'EEXIST') throw new CswarmError('IO_ERROR', `cannot create ${dir}: ${messageOf(error)}`)
  }
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new CswarmError('PATH_ESCAPE', `${dir} must be a real directory, not a symlink or file`)
  }
  if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700)

  try {
    writeFileSync(join(dir, '.gitignore'), '*\n', { flag: 'wx', mode: 0o644 })
  } catch (error) {
    if (errnoOf(error) !== 'EEXIST') throw new CswarmError('IO_ERROR', `cannot write ${dir}/.gitignore: ${messageOf(error)}`)
  }
  return dir
}

function tryReadKey(keyPath: string): string | undefined {
  try {
    return readFileSync(keyPath, 'utf8')
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined
    throw new CswarmError('INVALID_RECEIPT_KEY', `cannot read ${keyPath}: ${messageOf(error)}`)
  }
}

/** Reads an existing key; never creates one. Tightens loose permissions to 0600. */
export function readReceiptKey(repoRoot: string): string {
  const keyPath = join(repoRoot, '.swarm', 'receipt.key')
  let stat
  try {
    stat = lstatSync(keyPath)
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') throw new CswarmError('MISSING_RECEIPT_KEY', `${keyPath} does not exist: run measure-task first`)
    throw new CswarmError('INVALID_RECEIPT_KEY', `cannot stat ${keyPath}: ${messageOf(error)}`)
  }
  if (!stat.isFile()) throw new CswarmError('INVALID_RECEIPT_KEY', `${keyPath} must be a regular file`)
  if ((stat.mode & 0o077) !== 0) chmodSync(keyPath, 0o600)
  const text = (tryReadKey(keyPath) ?? '').trim()
  if (!RECEIPT_KEY.test(text)) {
    throw new CswarmError('INVALID_RECEIPT_KEY', `${keyPath} must hold 64 lowercase hex characters (32 bytes)`)
  }
  return text
}

// ---------------------------------------------------------------------------------------------
// git

export type GitResult = { status: number; stdout: Buffer; stderr: string }

/**
 * The hard timeout of one `git()` read: runtime/git's GIT_TIMEOUT_MS (10 minutes). A copy, not an
 * import: runtime/git imports this module.
 */
export const SUPPORT_GIT_TIMEOUT_MS = 10 * 60_000

/**
 * Sync, for read-only queries (v0.2 #150): rev-parse, symbolic-ref, ls-files, ls-tree, cat-file, diff,
 * log, show, status, --version. With optional locks off they take no lock, so there is nothing to
 * retry. Git that changes a repository belongs in supervisor/runtime/git (timeout, process-group kill,
 * lock retry); since #162 (E3.5d) the swarm engine's writes run there, and every remaining caller of
 * this helper, on the wave path or not, is a read. #162: a read that passes `timeoutMs` (a repo's
 * fsmonitor hook, a stalled filesystem) is killed (SIGTERM, as gitSync) and throws ACTIVITY_TIMEOUT.
 * `binary` and `timeoutMs` are spec seams.
 */
export function git(repo: string, args: readonly string[], options: { timeoutMs?: number; binary?: string } = {}): GitResult {
  const timeoutMs = options.timeoutMs ?? SUPPORT_GIT_TIMEOUT_MS
  const run = spawnSync(options.binary ?? 'git', ['--literal-pathspecs', '-C', repo, ...args], {
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    timeout: timeoutMs,
    killSignal: 'SIGTERM',
  })
  if (run.error !== undefined) {
    if ((run.error as { code?: string }).code === 'ETIMEDOUT') throw new CswarmError('ACTIVITY_TIMEOUT', `git ${args.join(' ')} in ${repo} passed its ${timeoutMs}ms timeout; it was killed`)
    throw new CswarmError('INVALID_GIT_REPO', `cannot run git: ${run.error.message}`)
  }
  return { status: run.status ?? 1, stdout: run.stdout, stderr: run.stderr.toString('utf8').trim() }
}

/** The repository root, which `--repo` must name exactly (so repo-relative paths mean one thing). */
export function resolveRepoRoot(repo: string): string {
  let real: string
  try {
    real = realpathSync(repo)
  } catch (error) {
    throw new CswarmError('INVALID_GIT_REPO', `${repo} does not exist: ${messageOf(error)}`)
  }
  // Sync is safe: one read-only `rev-parse --show-toplevel`, at a command's or a run's entry.
  const top = git(real, ['rev-parse', '--show-toplevel'])
  if (top.status !== 0) throw new CswarmError('INVALID_GIT_REPO', `${repo} is not a git repository: ${top.stderr}`)
  const root = realpathSync(top.stdout.toString('utf8').trim())
  if (root !== real) throw new CswarmError('INVALID_GIT_REPO', `${repo} is inside the repository ${root}; pass its root`)
  return real
}

/** `rev-parse --verify <rev>^{commit}` to a full commit id; fails closed on unborn HEAD or a bad rev. */
export function resolveCommit(repoRoot: string, rev: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/~^-]*$/.test(rev) || rev.includes('..')) {
    throw new CswarmError('INVALID_GIT_COMMIT', `${JSON.stringify(rev)} is not an acceptable commit name`)
  }
  // Sync is safe: one read-only `rev-parse --verify`; it takes no lock.
  const out = git(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`])
  const sha = out.stdout.toString('utf8').trim()
  if (out.status !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
    throw new CswarmError('INVALID_GIT_COMMIT', `${rev} does not name a commit in ${repoRoot}${rev === 'HEAD' ? ' (is HEAD unborn?)' : ''}`)
  }
  return sha
}

/** The checked-out branch name, or undefined when HEAD is detached. */
export function currentBranch(repoRoot: string): string | undefined {
  // Sync is safe: one read-only `symbolic-ref`; it takes no lock.
  const out = git(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const name = out.stdout.toString('utf8').trim()
  return out.status === 0 && name !== '' ? name : undefined
}

/**
 * How the $0 runners (e2e smoke, enterprise soak) remove their sandboxes and temp trees: forced,
 * recursive, and retried on EBUSY/ENOTEMPTY/EPERM (a git worktree or a just-exited child can still
 * hold a handle for a few ms), so a teardown after the last assertion cannot fail a passing run.
 */
export const RM_TREE_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const

/** Removes `path` with RM_TREE_OPTIONS; returns the error message instead of throwing. */
export function removeTree(path: string): string | undefined {
  try {
    rmSync(path, RM_TREE_OPTIONS)
    return undefined
  } catch (error) {
    return `could not remove ${path}: ${messageOf(error)}`
  }
}

/**
 * True when this module is the process entry point. Bundled, every module shares the bundle's
 * import.meta.url, so the entry file's own name must match too: otherwise importing plan-waves
 * into the supervisor CLI bundle would also run plan-waves' main.
 */
export function isEntryPoint(metaUrl: string, names: readonly string[], argv1: string | undefined = process.argv[1]): boolean {
  const entry = argv1
  if (entry === undefined) return false
  // v0.1.17: compare real paths. Node resolves the main module through symlinks (unless
  // --preserve-symlinks-main), so a plugin cache reached through a symlinked directory gave an
  // import.meta.url that never equalled argv[1] and the CLI exited 0 having printed nothing.
  const real = (path: string): string => {
    try {
      return realpathSync(path)
    } catch {
      return resolve(path)
    }
  }
  let self: string
  try {
    self = fileURLToPath(metaUrl)
  } catch {
    return false
  }
  if (metaUrl !== pathToFileURL(entry).href && real(self) !== real(resolve(entry))) return false
  return names.includes(basename(entry).replace(/\.(?:[cm]?js|ts)$/, ''))
}
