// Deterministic task budgeter: measures a worker's exact turn-1 context (T_initial) for a candidate
// manifest and admits it with an HMAC-signed receipt, or says MUST_SPLIT with a largest-first
// breakdown. Never guesses: exact counts from count_tokens, or a pessimistic bytes/2 bound.
// v0.2 E11.3 (#36): the mode is pinned per milestone and never mixed. count_tokens is retried on
// the TRANSIENT policy (runtime activity); a count still failing in exact mode answers UNKNOWN_RETRY,
// never a bytes/2 fallback that could flip the verdict to MUST_SPLIT.
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { canonicalJson, normalizeRepoPath } from '../shared/canonical'
import { EDIT_SLICES_SPEC, EDIT_SLICE_GROWTH_MARGIN_TOKENS, MONOLITH_SLICE_TOKENS, calledSignatureWindows, renderEditSlicesBlock, slicedReadRanges, editSlicesErrors, estimateTokensOfBytes, injectedSliceWindows, isTestFile, sliceBoundsErrors } from '../shared/edit-slices'
import type { EditSlices } from '../shared/edit-slices'
import {
  BUDGET_MANIFEST_FIELDS,
  CANDIDATE_EXTRA_FIELDS,
  SPEC_CARD_SEAM_SHAPE,
  UPSTREAM_CREATION_RESERVE_BYTES,
  compareCodeUnits,
  dynamicReserveFor,
  extractBudgetManifestPayload,
  receiptSignedPayload,
  reserveTurnsOf,
  stripLineRange,
  validateBudgetMeasurement,
  validateBudgetReceipt,
  validateSpecCard,
} from '../shared/schemas'
import type {
  BudgetManifestPayload,
  BudgetMeasurement,
  BudgetPolicy,
  BudgetReceipt,
  MeasureRefusal,
  MeasuredPiece,
  MeasurementMode,
  SpecCard,
  UnlistedImport,
  WorkerTier,
} from '../shared/schemas'
import { loadImportConfig, scanLocalImports } from './import-scan'
import { GitObjectReader, WorkingTreeReader } from './repo-reader'
import type { RepoReader } from './repo-reader'
import {
  CswarmError,
  ensureSwarmDir,
  errnoOf,
  errorJson,
  hmacSha256Hex,
  loadPolicy,
  messageOf,
  readJsonFile,
  resolveCommit,
  resolveRepoRoot,
  sha256Hex,
  specCardSha256,
  editSlicesSha256,
  isEntryPoint,
  writeFileAtomic,
} from './support'
import { GITHUB_DEVOPS_SPEC, devopsBlockForTask } from './devops-skill'
import { VERIFY_MODELS_SPEC, verifyModelBlockForTask } from './verify-model-skill'
import { renderSpecCardBlock } from './spec-card'
import { DEFAULT_NON_RETRYABLE, runActivity } from './runtime/activity'
import type { ActivityClock, RetryPolicy } from './runtime/activity'
import { ErrorClass } from '../shared/errors'
import { DOWNGRADED_ONE_WAY_DOOR_RULE, SLICE_WINDOW_FILE_MIN_TOKENS, SLICE_WINDOW_TOO_WIDE, SLICE_WINDOW_TOO_WIDE_RULE, WORKLOAD_RULES, evaluateRule, isBlocking, sliceWindowTooWideMessage } from './gates/rules'
import type { PlanCheckTask, RuleFinding, SliceWindowFact, WorkloadFacts } from './gates/rules'
import { repoOneWaySignals, repoRefactorDoorSignals } from './plan-prep'
import { boardMissionId, recordAdvisories } from './advisory-stats'
import { buildSymbolMap } from '../shared/symbol-index'
import { TIER_SYSTEM_PROMPTS, TIER_TOOLS, fileFooter, fileHeader, reservePlaceholder, taskFraming, workerHeaderMaxTokens } from './tier-prompts'
import type { FileMode } from './tier-prompts'

export const COUNT_TOKENS_URL = 'https://api.anthropic.com/v1/messages/count_tokens'
export const ANTHROPIC_VERSION = '2023-06-01'
export const COUNT_TOKENS_TIMEOUT_MS = 5_000
/** count_tokens retry (#36): TRANSIENT failures only (429/5xx, network, timeout), with backoff and full jitter. */
export const COUNT_TOKENS_RETRY: RetryPolicy = { initialMs: 500, factor: 2, maxMs: 4_000, maxAttempts: 3, nonRetryable: DEFAULT_NON_RETRYABLE }


export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  status: number
  json(): Promise<unknown>
}>

export type MeasureOptions = {
  /**
   * v0.1.17 live run 19: the turns the agent this measures for will run (a 4-turn repair pass), so
   * the reserve covers those turns only. Never more than the tier's reserve turns; absent means the tier's.
   */
  maxTurns?: number
  /**
   * v0.1.17 live run 23: the contract was written by the engine (a review or gate fix task), not the
   * planner. The planner's split advice (TASK_TOO_MUCH_WORK, TASK_TOO_MANY_BEHAVIOURS, TASK_TOO_CROWDED)
   * is skipped, since only the planner can split; the context-window verdict still applies.
   */
  engineAuthored?: boolean
  /** Path of the candidate manifest JSON (or pass `manifest`). */
  manifestPath?: string
  /** CLI only (v0.1.16): a JSON array of manifests measured in one call. */
  batchPath?: string
  manifest?: unknown
  repo: string
  commit?: string
  offlineFallback?: boolean
  strictExact?: boolean
  /** The API key; the CLI passes ANTHROPIC_API_KEY. Never logged or written anywhere. */
  apiKey?: string
  fetchImpl?: FetchLike
  timeoutMs?: number
  policyPath?: string
  /** v0.1.16: false when the mission's verification_mode is disabled (no verify-models block is sent). Default true. */
  verificationOn?: boolean
  /**
   * v0.2 #36: the measurement mode the milestone pinned at its start (`pinMeasurementMode`). Absent:
   * pinned from this call's own settings. Exact never degrades to fallback; fallback never calls count_tokens.
   */
  measurementMode?: MeasurementMode
  /** Injected time and jitter for the count_tokens retries (tests); default the system clock. */
  clock?: ActivityClock
  random?: () => number
  /** Cancels the count_tokens retries (the engine's run signal): an aborted run stops retrying. */
  signal?: AbortSignal
}

/**
 * v0.2 #36: the measurement mode a milestone pins at its start, from configuration only (never from a
 * count_tokens outcome): exact with an API key, the bytes/2 fallback offline or without a key.
 */
export function pinMeasurementMode(settings: { offlineFallback?: boolean; apiKey?: string }): MeasurementMode {
  return settings.offlineFallback === true || settings.apiKey === undefined || settings.apiKey === '' ? 'pessimistic_fallback' : 'exact_count_tokens'
}

export type MeasureResult = BudgetMeasurement | BudgetReceipt

// ---------------------------------------------------------------------------------------------
// Manifest

type Candidate = { payload: BudgetManifestPayload; upstreamCreations: string[]; specCard?: SpecCard; editSlices?: EditSlices }

/** The breakdown spec of a task's `<SPEC_CARD>` piece. */
export const SPEC_CARD_SPEC = '(spec_card)'

export function parseCandidate(value: unknown): Candidate {
  const errors: string[] = []
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CswarmError('INVALID_MANIFEST', 'the manifest must be a JSON object')
  }
  const record = value as Record<string, unknown>
  const allowed = new Set<string>([...BUDGET_MANIFEST_FIELDS, ...CANDIDATE_EXTRA_FIELDS])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      errors.push(
        key === 'worker_id' || key === 'worktree'
          ? `$.${key}: assigned by plan-waves after admission, not part of a candidate`
          : `$.${key}: unknown field`,
      )
    }
  }
  const payload = extractBudgetManifestPayload(value)
  if (!payload.ok) errors.push(...payload.errors)
  const upstream: string[] = []
  if (record.upstream_creations !== undefined) {
    if (!Array.isArray(record.upstream_creations)) {
      errors.push('$.upstream_creations: expected array')
    } else {
      record.upstream_creations.forEach((item, index) => {
        const parsed = normalizeRepoPath(item, { allowLineRange: false, allowGlobs: false })
        if (!parsed.ok) errors.push(`$.upstream_creations[${index}]: ${parsed.error}`)
        else if (upstream.includes(parsed.filePath)) errors.push(`$.upstream_creations[${index}]: duplicate ${JSON.stringify(parsed.filePath)}`)
        else upstream.push(parsed.filePath)
      })
    }
  }
  let specCard: SpecCard | undefined
  if (record.spec_card !== undefined) {
    const card = validateSpecCard(record.spec_card)
    if (card.ok) specCard = card.value
    else {
      // FIX-LIVE-2b: the seam_contract shape hint leads the whole refusal, ahead of candidate-level
      // errors, so the tool result's clip to the first few details never drops it.
      const lines = card.errors.map(error => `$.spec_card${error.slice(1)}`)
      const hint = `$.spec_card.seam_contract: expected ${SPEC_CARD_SEAM_SHAPE}`
      if (lines.includes(hint)) errors.unshift(hint)
      errors.push(...lines.filter(line => line !== hint))
    }
  }
  let editSlices: EditSlices | undefined
  if (record.edit_slices !== undefined) {
    const sliceErrors = editSlicesErrors(record.edit_slices, '$.edit_slices', payload.ok ? payload.value.edit_targets : undefined)
    if (sliceErrors.length > 0) errors.push(...sliceErrors)
    else editSlices = record.edit_slices as EditSlices
  }
  if (errors.length > 0 || !payload.ok) throw new CswarmError('INVALID_MANIFEST', 'the candidate manifest is invalid', errors)
  return { payload: payload.value, upstreamCreations: upstream.sort(compareCodeUnits), ...(specCard === undefined ? {} : { specCard }), ...(editSlices === undefined ? {} : { editSlices }) }
}

// ---------------------------------------------------------------------------------------------
// Text and line slicing

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Text of a file, refusing NUL bytes and invalid UTF-8 (binary files never enter a prompt). */
export function decodeText(path: string, bytes: Uint8Array): string {
  if (bytes.includes(0)) throw new CswarmError('BINARY_FILE_UNSUPPORTED', `${path} contains a NUL byte; binary files are not measured`)
  try {
    return UTF8.decode(bytes)
  } catch {
    throw new CswarmError('BINARY_FILE_UNSUPPORTED', `${path} is not valid UTF-8; binary files are not measured`)
  }
}

/** Number of lines: a final line without a terminator counts; a trailing newline adds no empty line. */
function lineStarts(text: string): number[] {
  if (text === '') return []
  const starts = [0]
  for (let i = text.indexOf('\n'); i !== -1 && i + 1 < text.length; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  return starts
}

export type LineSlice = { content: string; totalLines: number; endLine: number; clamped: boolean }

/** Lines start..end (1-indexed, inclusive) with their original `\n` / `\r\n` endings. */
export function sliceLines(path: string, text: string, start: number, end: number): LineSlice {
  const starts = lineStarts(text)
  const total = starts.length
  if (total === 0) throw new CswarmError('EMPTY_FILE_LINE_SLICE', `${path}:${start}-${end} slices an empty file`)
  if (start > total) throw new CswarmError('LINE_RANGE_PAST_EOF', `${path}:${start}-${end} starts past the last line (${total})`)
  const endLine = Math.min(end, total)
  const from = starts[start - 1] as number
  const to = endLine < total ? (starts[endLine] as number) : text.length
  return { content: text.slice(from, to), totalLines: total, endLine, clamped: end > total }
}

// ---------------------------------------------------------------------------------------------
// Token-count cache (.swarm/cache/token-counts.json)

type TokenCache = { entries: Record<string, number>; dirty: boolean; path: string; reset: boolean }

function loadCache(swarmDir: string): TokenCache {
  const path = join(swarmDir, 'cache', 'token-counts.json')
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return { entries: {}, dirty: false, path, reset: false }
    return { entries: {}, dirty: false, path, reset: true }
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as { version?: unknown; entries?: unknown }
      if (record.version === 1 && typeof record.entries === 'object' && record.entries !== null && !Array.isArray(record.entries)) {
        const entries: Record<string, number> = {}
        for (const [key, count] of Object.entries(record.entries as Record<string, unknown>)) {
          if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) entries[key] = count
        }
        return { entries, dirty: false, path, reset: false }
      }
    }
  } catch {
    // Corrupt JSON: start over with an empty cache, rewritten on the next save.
  }
  return { entries: {}, dirty: true, path, reset: true }
}

function saveCache(cache: TokenCache): void {
  if (!cache.dirty) return
  mkdirSync(join(cache.path, '..'), { recursive: true, mode: 0o700 })
  writeFileAtomic(cache.path, `${canonicalJson({ version: 1, entries: cache.entries })}\n`)
  cache.dirty = false
}

// ---------------------------------------------------------------------------------------------
// count_tokens

class CountError extends Error {
  /** The HTTP status of a non-200 answer: `classify` reads it (429/5xx are TRANSIENT, other statuses are not retried). */
  readonly status: number | undefined
  /** A rejected key (401/403) is PREREQUISITE; otherwise `classify` decides. After the retries: the final class. */
  readonly class: ErrorClass | undefined
  constructor(message: string, status?: number, errorClass?: ErrorClass) {
    super(message)
    this.status = status
    this.class = errorClass ?? (status === 401 || status === 403 ? ErrorClass.PREREQUISITE : undefined)
  }
}

async function countOnce(fetchImpl: FetchLike, apiKey: string, body: Record<string, unknown>, signal: AbortSignal): Promise<number> {
  let response: Awaited<ReturnType<FetchLike>>
  let json: { input_tokens?: unknown }
  try {
    response = await fetchImpl(COUNT_TOKENS_URL, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
    if (response.status !== 200) throw new CountError(`count_tokens answered HTTP ${response.status}`, response.status)
    // A 200 with a non-JSON body is a proxy or gateway fault, so it stays TRANSIENT (retried), like a network error.
    json = (await response.json().catch((error: unknown) => { throw new CountError(`count_tokens answered a non-JSON body: ${messageOf(error)}`) })) as { input_tokens?: unknown }
  } catch (error) {
    if (error instanceof CountError) throw error
    throw new CountError(`count_tokens network error: ${messageOf(error)}`)
  }
  if (typeof json.input_tokens !== 'number' || !Number.isSafeInteger(json.input_tokens) || json.input_tokens < 0) {
    throw new CountError('count_tokens answered without a valid input_tokens')
  }
  return json.input_tokens
}

/** One count, retried on the TRANSIENT policy; each attempt has its own `timeoutMs` deadline. */
async function countTokens(
  fetchImpl: FetchLike,
  apiKey: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  run: { clock?: ActivityClock; random?: () => number; signal?: AbortSignal },
): Promise<number> {
  const result = await runActivity(
    { key: 'count_tokens', timeoutMs, retry: COUNT_TOKENS_RETRY, run: ctx => countOnce(fetchImpl, apiKey, body, ctx.signal) },
    { ...(run.clock === undefined ? {} : { clock: run.clock }), ...(run.random === undefined ? {} : { random: run.random }), ...(run.signal === undefined ? {} : { signal: run.signal }) },
  )
  if (result.ok) return result.value
  throw new CountError(result.attempts > 1 ? `${result.message} (after ${result.attempts} attempts)` : result.message, undefined, result.class)
}

// ---------------------------------------------------------------------------------------------
// Measurement

type Piece = MeasuredPiece & {
  /** Text counted for this piece in exact mode ('' for none). */
  content: string
  /** Header + footer, counted with the framing in exact mode. */
  frame: string
  cacheKey?: string
}

type Loaded = { text: string; sha: string; bytes: number }

function loadFile(reader: RepoReader, path: string, cache: Map<string, Loaded>): Loaded {
  const hit = cache.get(path)
  if (hit !== undefined) return hit
  const bytes = reader.read(path)
  const loaded = { text: decodeText(path, bytes), sha: sha256Hex(bytes), bytes: bytes.length }
  cache.set(path, loaded)
  return loaded
}

function makePiece(base: Omit<Piece, 'bytes' | 'tokens' | 'frame'>, mode: FileMode, filePath: string, lines?: { start: number; end: number }): Piece {
  const header = fileHeader(filePath, mode, lines)
  const footer = fileFooter(base.content)
  return { ...base, frame: header + footer, bytes: Buffer.byteLength(header + base.content + footer, 'utf8'), tokens: 0 }
}

export function dynamicReserveOf(policy: BudgetPolicy, tier: WorkerTier, turns?: number): number {
  return dynamicReserveFor(policy[tier], turns)
}

export async function measureTask(options: MeasureOptions): Promise<MeasureResult> {
  if (options.strictExact === true && options.offlineFallback === true) {
    throw new CswarmError('USAGE', '--strict-exact and --offline-fallback contradict each other')
  }
  const { policy, policyHash } = loadPolicy(options.policyPath)
  const raw = options.manifest ?? readJsonFile(options.manifestPath ?? '', 'INVALID_MANIFEST', 'manifest')
  const { payload: manifest, upstreamCreations, specCard, editSlices } = parseCandidate(raw)
  const tierPolicy = policy[manifest.tier]

  const root = resolveRepoRoot(options.repo)
  const gitHead = resolveCommit(root, options.commit ?? 'HEAD')
  // v0.1.17 live gate (run 3): the door rule plan_waves enforces is deterministic from the repo, so it
  // is refused here, while the planner still measures, never first on its last plan_waves turn.
  // v0.2 E10.1: the registry's door rule, the one plan_waves and the spawn gate run.
  const warnings: string[] = []
  // E10.7b (#147): the advisory rules that fired, recorded in the advisory telemetry when the task is admitted.
  const fired: string[] = []
  // v0.2 E7.2 (#62): task-level refusals answer MUST_SPLIT with their reasons instead of throwing.
  const refusals: MeasureRefusal[] = []
  if (specCard?.door_type === 'two_way') {
    const task = { task_id: typeof (raw as Record<string, unknown>).task_id === 'string' ? ((raw as Record<string, unknown>).task_id as string) : 'candidate', edit_targets: manifest.edit_targets, contract: manifest.contract, spec_card: specCard }
    enforce(evaluateRule(DOWNGRADED_ONE_WAY_DOOR_RULE, { task: task as PlanCheckTask, ctx: { oneWaySignals: repoOneWaySignals(root), refactorDoorSignals: repoRefactorDoorSignals(root) } }), warnings, fired, refusals, ', then measure again')
  }
  const reader: RepoReader = options.commit === undefined ? new WorkingTreeReader(root) : new GitObjectReader(root, gitHead)

  const files = new Map<string, Loaded>()
  const pieces: Piece[] = []
  const newEditTargets: string[] = []
  const assumed: string[] = []
  const editSet = new Set(manifest.edit_targets)
  const upstreamSet = new Set(upstreamCreations)
  const referenced = new Set<string>()
  // v0.1.17 audit: each injected window of a sliced file, for SLICE_WINDOW_TOO_WIDE.
  const sliceWindows: SliceWindowFact[] = []
  const taskId = typeof (raw as { task_id?: unknown }).task_id === 'string' ? ((raw as { task_id: string }).task_id) : 'task'

  for (const path of manifest.edit_targets) {
    const kind = reader.inspect(path)
    if (kind === 'directory') throw new CswarmError('IS_DIRECTORY', `edit target ${path} is a directory`)
    if (kind === 'missing') {
      newEditTargets.push(path)
      pieces.push(makePiece({ kind: 'new_edit_target', spec: path, content: '' }, 'create', path))
      continue
    }
    const file = loadFile(reader, path, files)
    const totalLines = lineStarts(file.text).length
    const slices = editSlices?.[path]
    if (slices !== undefined) {
      // v0.1.17: only the padded, merged windows are injected and charged, plus one growth margin.
      const bounds = sliceBoundsErrors(path, slices, totalLines)
      if (bounds.length > 0) throw new CswarmError('INVALID_MANIFEST', `edit_slices for ${path} fall outside the file`, bounds)
      const fileTokens = estimateTokensOfBytes(file.bytes)
      const symbols = fileTokens > SLICE_WINDOW_FILE_MIN_TOKENS ? buildSymbolMap(path, file.text).symbols : []
      for (const window of injectedSliceWindows(slices, totalLines)) {
        const slice = sliceLines(path, file.text, window.start, window.end)
        sliceWindows.push({ path, fileTokens, start: window.start, end: slice.endLine, tokens: estimateTokensOfBytes(Buffer.byteLength(slice.content, 'utf8')), symbols: symbols.filter(symbol => symbol.start >= window.start && symbol.start <= slice.endLine) })
        pieces.push(
          makePiece(
            { kind: 'edit_slice', spec: `${path}:${window.start}-${slice.endLine}`, content: slice.content, file_sha256: file.sha, total_lines: totalLines, start_line: window.start, end_line: slice.endLine, cacheKey: `${file.sha}:${window.start}-${slice.endLine}` },
            'edit',
            path,
            { start: window.start, end: slice.endLine },
          ),
        )
      }
      // v0.1.17 live run 25: the planner's ranged read_only_refs on this sliced target, as read windows.
      const windows = injectedSliceWindows(slices, totalLines)
      const readRanges = slicedReadRanges(path, manifest.read_only_refs, windows, totalLines)
      for (const range of readRanges) {
        const slice = sliceLines(path, file.text, range.start, range.end)
        pieces.push(
          makePiece(
            { kind: 'read_only_ref', spec: `${path}:${range.start}-${slice.endLine}`, content: slice.content, file_sha256: file.sha, total_lines: totalLines, start_line: range.start, end_line: slice.endLine, cacheKey: `${file.sha}:${range.start}-${slice.endLine}` },
            'read',
            path,
            { start: range.start, end: slice.endLine },
          ),
        )
      }
      // v0.1.17 live run 25: the declarations of this source's public methods the task's tests call.
      const callers = manifest.edit_targets.filter(other => other !== path && isTestFile(other) && reader.inspect(other) === 'file').map(other => loadFile(reader, other, files).text)
      for (const signature of calledSignatureWindows(path, file.text, [...windows, ...readRanges], callers)) {
        const slice = sliceLines(path, file.text, signature.start, signature.end)
        pieces.push(
          makePiece(
            { kind: 'edit_slice', spec: `${path}:${signature.start}-${slice.endLine}`, content: slice.content, file_sha256: file.sha, total_lines: totalLines, start_line: signature.start, end_line: slice.endLine, cacheKey: `${file.sha}:${signature.start}-${slice.endLine}` },
            'read',
            path,
            { start: signature.start, end: slice.endLine },
          ),
        )
      }
      pieces.push({ kind: 'edit_slice_margin', spec: `${path}(growth margin)`, bytes: EDIT_SLICE_GROWTH_MARGIN_TOKENS * 2, tokens: 0, content: '', frame: '' })
      continue
    }
    if (editSlices !== undefined && estimateTokensOfBytes(file.bytes) > MONOLITH_SLICE_TOKENS) {
      warnings.push(`${path} is ~${estimateTokensOfBytes(file.bytes)} tokens and injected whole; pass edit_slices for it ([MONOLITH_SLICE_REQUIRED])`)
    }
    pieces.push(
      makePiece(
        { kind: 'edit_target', spec: path, content: file.text, file_sha256: file.sha, total_lines: totalLines, cacheKey: `${file.sha}:full` },
        'edit',
        path,
      ),
    )
  }

  for (const spec of manifest.read_only_refs) {
    const parsed = normalizeRepoPath(spec, { allowLineRange: true, allowGlobs: false })
    if (!parsed.ok) throw new CswarmError('INVALID_MANIFEST', `${spec}: ${parsed.error}`)
    const path = parsed.filePath
    referenced.add(path)
    const range = parsed.startLine !== undefined && parsed.endLine !== undefined ? { start: parsed.startLine, end: parsed.endLine } : undefined
    if (editSet.has(path)) {
      // v0.1.17 live: a sliced target is not injected whole; the old text drew a needless re-measure.
      warnings.push(
        editSlices?.[path] === undefined
          ? `read_only_ref ${spec} overlaps edit target ${path}, which is injected whole; its bytes are not counted twice`
          : range === undefined
            ? `read_only_ref ${spec} is dropped: ${path} is sliced (edit_slices), so a whole-file ref would undo the slicing; give it a line range (path:start-end) to inject that window read-only`
            : `read_only_ref ${spec} is injected as a read-only window of the sliced ${path} (lines its edit_slices already hold are not counted twice)`,
      )
      if (editSlices?.[path] === undefined || range === undefined) pieces.push({ kind: 'overlap_skipped', spec, bytes: 0, tokens: 0, content: '', frame: '' })
      continue
    }
    const kind = reader.inspect(path)
    if (kind === 'directory') throw new CswarmError('IS_DIRECTORY', `read_only_ref ${spec} is a directory`)
    if (kind === 'missing') {
      if (!upstreamSet.has(path)) {
        refusals.push({ code: 'MISSING_READ_ONLY_REF', message: `read_only_ref ${spec} does not exist at ${gitHead}; list it in upstream_creations if an earlier task creates it` })
        continue
      }
      if (!assumed.includes(path)) assumed.push(path)
      pieces.push(makePiece({ kind: 'upstream_reserve', spec, content: reservePlaceholder(UPSTREAM_CREATION_RESERVE_BYTES) }, 'read', path, range))
      continue
    }
    const file = loadFile(reader, path, files)
    if (range === undefined) {
      pieces.push(
        makePiece(
          { kind: 'read_only_ref', spec, content: file.text, file_sha256: file.sha, total_lines: lineStarts(file.text).length, cacheKey: `${file.sha}:full` },
          'read',
          path,
        ),
      )
      continue
    }
    const slice = sliceLines(spec, file.text, range.start, range.end)
    if (slice.clamped) warnings.push(`read_only_ref ${spec} ends past the last line (${slice.totalLines}); clamped to ${range.start}-${slice.endLine}`)
    pieces.push(
      makePiece(
        {
          kind: 'read_only_ref',
          spec,
          content: slice.content,
          file_sha256: file.sha,
          total_lines: slice.totalLines,
          start_line: range.start,
          end_line: slice.endLine,
          clamped: slice.clamped,
          cacheKey: `${file.sha}:${range.start}-${slice.endLine}`,
        },
        'read',
        path,
        { start: range.start, end: slice.endLine },
      ),
    )
  }
  for (const path of upstreamCreations) {
    if (!referenced.has(path)) warnings.push(`upstream_creations entry ${path} is not a read_only_ref; ignored`)
    else if (!assumed.includes(path)) warnings.push(`upstream_creations entry ${path} already exists at ${gitHead}; its real bytes were measured`)
  }

  const framing = taskFraming(manifest)
  const framingText = framing.open + framing.close
  pieces.push({ kind: 'framing', spec: '(framing)', bytes: Buffer.byteLength(framingText, 'utf8'), tokens: 0, content: '', frame: '' })
  // v0.1.16 Michelin: the task's <SPEC_CARD> block, the very bytes workerMessage injects.
  const card = specCard === undefined ? '' : renderSpecCardBlock(specCard)
  if (card !== '') pieces.push({ kind: 'spec_card', spec: SPEC_CARD_SPEC, bytes: Buffer.byteLength(card, 'utf8'), tokens: 0, content: card, frame: '', cacheKey: sha256Hex(card) })
  // v0.1.17 audit: a half-file window is not a slice, whether or not it fits the budget.
  enforce(evaluateRule(SLICE_WINDOW_TOO_WIDE_RULE, { taskId, windows: sliceWindows }), warnings, fired, refusals)

  // v0.1.17: the <EDIT_SLICES> block workerMessage injects for a sliced task, byte for byte.
  const slicesBlock = renderEditSlicesBlock(editSlices, path => (files.has(path) ? lineStarts((files.get(path) as Loaded).text).length : 0))
  if (slicesBlock !== '') pieces.push({ kind: 'edit_slice', spec: EDIT_SLICES_SPEC, bytes: Buffer.byteLength(slicesBlock, 'utf8'), tokens: 0, content: slicesBlock, frame: '', cacheKey: sha256Hex(slicesBlock) })
  // v0.1.16: a DevOps/GitHub task carries the github-devops skill in its turn-1 context, counted
  // here byte for byte (and token for token in exact mode) so the receipt stays exact.
  const devops = devopsBlockForTask(manifest)
  if (devops !== '') pieces.push({ kind: 'devops_skill', spec: GITHUB_DEVOPS_SPEC, bytes: Buffer.byteLength(devops, 'utf8'), tokens: 0, content: devops, frame: '', cacheKey: sha256Hex(devops) })
  // v0.1.16: likewise the verify-models block a modelable source task carries while verification is on.
  const verifyModels = options.verificationOn === false ? '' : verifyModelBlockForTask(manifest)
  if (verifyModels !== '') pieces.push({ kind: 'verify_models_skill', spec: VERIFY_MODELS_SPEC, bytes: Buffer.byteLength(verifyModels, 'utf8'), tokens: 0, content: verifyModels, frame: '', cacheKey: sha256Hex(verifyModels) })
  const injectedBytes = pieces.reduce((sum, piece) => sum + piece.bytes, 0)

  // Static 1-hop imports of existing edit targets that the manifest does not cover.
  const covered = new Set<string>([...manifest.edit_targets, ...manifest.read_only_refs.map(stripLineRange)])
  // tsconfig/jsconfig aliases, composer PSR-4 and go.mod, read once for this measurement.
  const importConfig = loadImportConfig(reader)
  const unlisted = new Map<string, UnlistedImport>()
  for (const path of manifest.edit_targets) {
    const file = files.get(path)
    if (file === undefined) continue
    for (const imported of scanLocalImports(reader, path, file.text, importConfig)) {
      if (covered.has(imported)) continue
      const known = unlisted.get(imported)
      if (known !== undefined) {
        if (!known.imported_by.includes(path)) known.imported_by.push(path)
        continue
      }
      let bytes: number
      try {
        bytes = reader.read(imported).length
      } catch {
        continue
      }
      unlisted.set(imported, { path: imported, bytes, imported_by: [path] })
    }
  }
  const unlistedImports = [...unlisted.values()]
    .map(entry => ({ ...entry, imported_by: entry.imported_by.sort(compareCodeUnits) }))
    .sort((a, b) => b.bytes - a.bytes || compareCodeUnits(a.path, b.path))

  // Measure.
  const { dir: swarmDir, receiptKeyHex } = ensureSwarmDir(root)
  let mode: MeasurementMode = 'pessimistic_fallback'
  let fallbackReason: string | undefined
  let basePromptTokens = tierPolicy.basePromptFallbackTokens
  const apiKey = options.apiKey !== undefined && options.apiKey !== '' ? options.apiKey : undefined
  const pinned = options.measurementMode ?? pinMeasurementMode(options)
  if (pinned === 'exact_count_tokens' && options.offlineFallback === true) throw new CswarmError('USAGE', '--offline-fallback contradicts the milestone\'s pinned exact_count_tokens mode')

  if (options.offlineFallback === true) {
    fallbackReason = '--offline-fallback was passed'
  } else if (apiKey === undefined) {
    if (options.strictExact === true) throw new CswarmError('EXACT_COUNT_UNAVAILABLE', '--strict-exact needs ANTHROPIC_API_KEY for count_tokens')
    if (pinned === 'exact_count_tokens') throw new CswarmError('EXACT_COUNT_UNAVAILABLE', 'the milestone pinned exact_count_tokens but ANTHROPIC_API_KEY is not set')
    fallbackReason = 'ANTHROPIC_API_KEY is not set'
  } else if (pinned === 'pessimistic_fallback') {
    if (options.strictExact === true) throw new CswarmError('USAGE', '--strict-exact contradicts the milestone\'s pinned pessimistic_fallback mode')
    fallbackReason = 'the milestone pinned pessimistic_fallback'
  } else {
    const cache = loadCache(swarmDir)
    if (cache.reset) warnings.push('the token-count cache was unreadable and was reset')
    const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike)
    const timeoutMs = options.timeoutMs ?? COUNT_TOKENS_TIMEOUT_MS
    const model = tierPolicy.model
    const counted = async (key: string, body: Record<string, unknown>): Promise<number> => {
      const hit = cache.entries[key]
      if (hit !== undefined) return hit
      const count = await countTokens(fetchImpl, apiKey, { model, ...body }, timeoutMs, { ...(options.clock === undefined ? {} : { clock: options.clock }), ...(options.random === undefined ? {} : { random: options.random }), ...(options.signal === undefined ? {} : { signal: options.signal }) })
      cache.entries[key] = count
      cache.dirty = true
      return count
    }
    const user = (content: string) => ({ messages: [{ role: 'user', content }] })
    try {
      const system = TIER_SYSTEM_PROMPTS[manifest.tier]
      const tools = TIER_TOOLS[manifest.tier]
      const base = await counted(`base:${model}:${sha256Hex(system)}:${sha256Hex(canonicalJson(tools))}`, { system, tools, ...user('.') })
      const exactTokens: number[] = []
      for (const piece of pieces) {
        if (piece.kind === 'framing') {
          const text = framingText + pieces.map(p => p.frame).join('')
          // Plus the worst-case mission header, TASK / OUTCOMES / MODE lines and (Sonnet) REPO_LESSONS block the worker message opens with.
          exactTokens.push((await counted(`text:${model}:${sha256Hex(text)}`, user(text))) + workerHeaderMaxTokens(manifest.tier))
        } else if (piece.kind === 'upstream_reserve') {
          exactTokens.push(Math.ceil(UPSTREAM_CREATION_RESERVE_BYTES / 2))
        } else if (piece.kind === 'edit_slice_margin') {
          exactTokens.push(EDIT_SLICE_GROWTH_MARGIN_TOKENS)
        } else if (piece.content === '' || piece.cacheKey === undefined) {
          exactTokens.push(0)
        } else {
          exactTokens.push(await counted(`file:${model}:${piece.cacheKey}`, user(piece.content)))
        }
      }
      pieces.forEach((piece, index) => {
        piece.tokens = exactTokens[index] as number
      })
      basePromptTokens = base
      mode = 'exact_count_tokens'
    } catch (error) {
      if (!(error instanceof CountError)) throw error
      saveCache(cache)
      // #36: exact mode never degrades to bytes/2 (a ~2x overstatement that flips verdicts to MUST_SPLIT).
      // Only a TRANSIENT failure is worth measuring again; a rejected key or request is not.
      if (error.class === ErrorClass.PREREQUISITE) throw new CswarmError('EXACT_COUNT_UNAVAILABLE', `${error.message}: count_tokens refused the API key`)
      if (error.class !== ErrorClass.TRANSIENT) throw new CswarmError('EXACT_COUNT_REJECTED', error.message)
      if (options.strictExact === true) throw new CswarmError('EXACT_COUNT_FAILED', `${error.message} (--strict-exact)`)
      throw new CswarmError('UNKNOWN_RETRY', `${error.message}: the exact count is unknown, retry the measurement`)
    }
    saveCache(cache)
  }

  let measuredInitial: number
  if (mode === 'pessimistic_fallback') {
    for (const piece of pieces) piece.tokens = Math.ceil(piece.bytes / 2)
    measuredInitial = basePromptTokens + Math.ceil(injectedBytes / 2)
  } else {
    measuredInitial = basePromptTokens + pieces.reduce((sum, piece) => sum + piece.tokens, 0)
  }

  const dynamicReserve = dynamicReserveOf(policy, manifest.tier, options.maxTurns)
  const maxInitialAllowed = tierPolicy.softCap - dynamicReserve
  const fits = measuredInitial <= maxInitialAllowed
  if (!fits) {
    // v0.1.17: a monolith edit target is split by slicing it, never by moving its code out.
    for (const path of manifest.edit_targets) {
      const file = files.get(path)
      if (file === undefined || editSlices?.[path] !== undefined || estimateTokensOfBytes(file.bytes) <= MONOLITH_SLICE_TOKENS) continue
      warnings.push(`[MONOLITH_SLICE_REQUIRED] ${path} is ${lineStarts(file.text).length} lines (~${estimateTokensOfBytes(file.bytes)} tokens): pass edit_slices {"${path}":[{"start_line":a,"end_line":b,"label":"method"}]} from the file index`)
    }
    // v0.1.17 audit: a sliced task over budget names its widest monolith windows and how to narrow them.
    const widest = [...sliceWindows].filter(window => window.fileTokens > SLICE_WINDOW_FILE_MIN_TOKENS).sort((a, b) => b.tokens - a.tokens || a.start - b.start).slice(0, 2)
    if (widest.length > 0 && !refusals.some(refusal => refusal.code === SLICE_WINDOW_TOO_WIDE)) warnings.push(`${SLICE_WINDOW_TOO_WIDE}: ${sliceWindowTooWideMessage(taskId, widest)}`)
    const split = splitSuggestion(taskId, manifest.edit_targets, pieces, measuredInitial, maxInitialAllowed)
    if (split !== undefined) warnings.push(split)
  }
  // v0.1.17 live gate (#4150/#4151): a task that fits but leaves a worker no room to read, edit and
  // re-run verify is refused while the planner still measures. T1 over a service monolith and its test
  // monolith measured 46,511 of 46,848 and ran out of turns three times; tasks at or under ~78% finished.
  // v0.1.17 live gate (run 15): work, not size. Every sonnet task that finished had a contract of
  // <= 243 words; every one that ran out of its turns had >= 320 (T1 at 35,008 tokens: 401 words).
  const sliced = Object.keys(editSlices ?? {}).filter(path => manifest.edit_targets.includes(path))
  const workload: WorkloadFacts = {
    taskId,
    tier: manifest.tier,
    plannerGated: options.engineAuthored !== true && fits,
    // v0.2 (#34): the turns the live work limits were calibrated on (the reserve's budgeted turns), not
    // the maxTurns backstop: the refusal text names the worker those live runs used.
    maxTurns: reserveTurnsOf(tierPolicy),
    contractWords: manifest.contract.split(/\s+/).filter(word => word !== '').length,
    outcomeRules: countOutcomeRules(manifest.contract),
    sliced: sliced.map(path => ({ path, tokens: sliceWindows.filter(window => window.path === path).reduce((sum, window) => sum + window.tokens, 0) })),
    measuredInitial,
    maxInitialAllowed,
    crowdedSplitAdvice: CROWDED_SPLIT_ADVICE,
  }
  for (const entry of WORKLOAD_RULES) enforce(evaluateRule(entry, workload), warnings, fired, refusals)
  const verdict = fits && refusals.length === 0 ? 'ADMIT' : 'MUST_SPLIT'
  // A refusal leads the warnings (as `CODE: message`), so a reader of the warnings alone still sees why.
  warnings.unshift(...refusals.map(refusal => `${refusal.code}: ${refusal.message}`))
  const breakdown: MeasuredPiece[] = pieces
    .map(({ content: _content, frame: _frame, cacheKey: _cacheKey, ...piece }) => piece)
    .sort((a, b) => b.tokens - a.tokens || b.bytes - a.bytes || compareCodeUnits(a.spec, b.spec))

  const measurement: BudgetMeasurement = {
    receipt_version: 1,
    spec_card_sha256: specCardSha256(specCard),
    ...(editSlices === undefined ? {} : { edit_slices_sha256: editSlicesSha256(editSlices) as string }),
    verdict,
    tier: manifest.tier,
    model: tierPolicy.model,
    git_head: gitHead,
    source: reader.source,
    policy_hash: policyHash,
    policy_version: policy.skill_version,
    manifest,
    measurement_mode: mode,
    ...(fallbackReason === undefined ? {} : { fallback_reason: fallbackReason }),
    base_prompt_tokens: basePromptTokens,
    injected_bytes: injectedBytes,
    measured_initial: measuredInitial,
    dynamic_reserve: dynamicReserve,
    max_initial_allowed: maxInitialAllowed,
    ...(options.maxTurns !== undefined && Number.isSafeInteger(options.maxTurns) && options.maxTurns >= 1 && options.maxTurns < reserveTurnsOf(tierPolicy) ? { max_turns: options.maxTurns } : {}),
    worst_case_tokens: measuredInitial + dynamicReserve,
    soft_cap: tierPolicy.softCap,
    hard_cap: tierPolicy.hardCap,
    ...(fits ? {} : { over_by: measuredInitial - maxInitialAllowed }),
    ...(refusals.length === 0 ? {} : { refusals }),
    largest_first_breakdown: breakdown,
    new_edit_targets: newEditTargets.sort(compareCodeUnits),
    assumed_upstream_creations: assumed.sort(compareCodeUnits),
    unlisted_imports: unlistedImports,
    warnings,
  }

  if (verdict === 'MUST_SPLIT') {
    const check = validateBudgetMeasurement(measurement, policy)
    if (!check.ok) throw new CswarmError('INTERNAL_ERROR', 'measurement failed its own validation', check.errors)
    return measurement
  }

  const receiptHash = hmacSha256Hex(receiptKeyHex, receiptSignedPayload(measurement))
  const receipt: BudgetReceipt = { ...measurement, verdict: 'ADMIT', receipt_hash: receiptHash }
  const check = validateBudgetReceipt(receipt, policy)
  if (!check.ok) throw new CswarmError('INTERNAL_ERROR', 'receipt failed its own validation', check.errors)
  const receiptsDir = join(swarmDir, 'receipts')
  mkdirSync(receiptsDir, { recursive: true, mode: 0o700 })
  writeFileAtomic(join(receiptsDir, `${receiptHash}.json`), `${canonicalJson(receipt)}\n`)
  const rawTaskId = (raw as { task_id?: unknown }).task_id
  if (fired.length > 0) recordAdvisories(root, boardMissionId(root), fired.map(rule_id => ({ rule_id, ...(typeof rawTaskId === 'string' && rawTaskId !== '' ? { task_id: rawTaskId } : {}) })))
  return receipt
}

// ---------------------------------------------------------------------------------------------
// CLI

export const MEASURE_USAGE = 'usage: measure-task (--manifest <path> | --batch <manifests.json>) --repo <path> [--commit <sha>] [--offline-fallback] [--strict-exact]'

/**
 * v0.1.17 live (PLAN_NOT_WRITTEN after three MUST_SPLIT tries): a grouping of the edit targets into
 * tasks that each fit, first-fit decreasing. Each group carries the base prompt and every piece that
 * is not an edit target's own (read refs, framing): a ceiling, since a split task may drop refs it
 * does not need. A target that cannot fit even alone is named so it gets sliced instead.
 */
export function splitSuggestion(taskId: string, editTargets: readonly string[], pieces: readonly { kind: string; spec: string; tokens: number }[], measured: number, max: number): string | undefined {
  if (editTargets.length < 2) return undefined
  const ownerOf = (spec: string): string | undefined => editTargets.find(path => spec === path || spec.startsWith(`${path}:`) || spec.startsWith(`${path}(`))
  const own = new Map<string, number>(editTargets.map(path => [path, 0]))
  let owned = 0
  for (const piece of pieces) {
    const owner = ownerOf(piece.spec)
    if (owner === undefined || piece.kind === 'read_only_ref' || piece.kind === 'upstream_reserve') continue
    own.set(owner, (own.get(owner) ?? 0) + piece.tokens)
    owned += piece.tokens
  }
  const shared = Math.max(0, measured - owned)
  const groups: { targets: string[]; tokens: number }[] = []
  const alone: string[] = []
  for (const [path, tokens] of [...own].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    if (shared + tokens > max) {
      alone.push(`${path} ~${shared + tokens}`)
      continue
    }
    const group = groups.find(item => item.tokens + tokens <= max)
    if (group === undefined) groups.push({ targets: [path], tokens: shared + tokens })
    else {
      group.targets.push(path)
      group.tokens += tokens
    }
  }
  if (groups.length < 2 && alone.length === 0) return undefined
  const named = groups.map((group, index) => `${taskId}${String.fromCharCode(97 + index)}: [${group.targets.join(', ')}] ~${group.tokens} tokens`)
  return `[SPLIT_SUGGESTION] ${named.join('; ')}${alone.length > 0 ? `; too large even alone (slice it with edit_slices): ${alone.join(', ')}` : ''} (each with the read_only_refs it needs; a later task depends_on the one whose code it uses; measure each)`
}

// v0.2 E10.1: measure's planner gates (and their limits) are declared in the rule registry.
export { CONTRACT_MAX_OUTCOME_RULES, CONTRACT_WORK_MAX_WORDS, CROWDED_SLICED_RATIO, TASK_TOO_CROWDED, TASK_TOO_MANY_BEHAVIOURS, TASK_TOO_MUCH_WORK } from './gates/rules'

/** v0.1.17 live run 17: TASK_TOO_CROWDED's split advice (a split by behaviour, never a fix apart from its test). */
const CROWDED_SPLIT_ADVICE =
  'split it by behavior, each task keeping its source slice and the test that proves it; put new tests in a new test file rather than the existing monolith test file (never split a bugfix from its test: the test must fail on the base without the fix), then measure each'

/**
 * A registry finding: an invariant one is a task-level refusal (its id is the code: the measure answers
 * MUST_SPLIT with it, v0.2 E7.2 #62); an advisory one is a warning, recorded when the task is admitted.
 */
function enforce(finding: RuleFinding | undefined, warnings: string[], fired: string[], refusals: MeasureRefusal[], suffix = ''): void {
  if (finding === undefined) return
  if (isBlocking(finding)) {
    refusals.push({ code: finding.id, message: `${finding.message}${suffix}` })
    return
  }
  warnings.push(`${finding.id}: ${finding.message}`)
  fired.push(finding.id)
}

/** Quotes, brackets and punctuation around an arrow's operand. */
const OPERAND_EDGES = /^[`'"([{<*_]+|[`'"\])}>*_.,;:!?]+$/g
/** A `NAME=` / `NAME:` prefix on an operand (`PRICE=300`): the change is to the value. */
const OPERAND_NAME = /^[A-Za-z_$][\w.$-]*[=:](?=.)/

/** An arrow's operand, normalized: edges and any `NAME=` prefix stripped, lower-cased. */
function outcomeOperand(token: string): string {
  return token.replace(OPERAND_EDGES, '').replace(OPERAND_NAME, '').replace(OPERAND_EDGES, '').toLowerCase()
}

/**
 * The distinct "X -> Y" input->outcome rules a contract specifies. v0.1.17 live run 23: a member access
 * written in the contract (PHP `$site->forceDelete()`, `DB::table('jobs')->count()`) is code, not a
 * rule: an arrow right after an identifier, `)`, `]` or quote and right before a name is not counted.
 * v0.2 E7.2 (#62): a rule is the pair of operands next to its arrow (the word before, the word after,
 * normalized by outcomeOperand), counted once however many places repeat it: one constant changed
 * 300 -> 500 in 7 files is 1 rule, not 7.
 * Known limit: an operand is only the one word next to the arrow, so distinct rules that share those
 * words merge (`missing token -> 401; expired token -> 401` counts 1). It feeds an advisory only, so an
 * undercount is a missed advisory, never a refused task.
 */
export function countOutcomeRules(contract: string): number {
  const pairs = new Set<string>()
  for (const match of contract.matchAll(/->|→/g)) {
    const at = match.index ?? 0
    const memberAccess = match[0] === '->' && /[\w)\]'"]/.test(contract[at - 1] ?? '') && /[A-Za-z_$]/.test(contract[at + 2] ?? '')
    if (memberAccess) continue
    const before = contract.slice(0, at).trimEnd().split(/\s+/).pop() ?? ''
    const after = contract.slice(at + match[0].length).trimStart().split(/\s+/)[0] ?? ''
    pairs.add(`${outcomeOperand(before)}\u0000${outcomeOperand(after)}`)
  }
  return pairs.size
}

/** Manifests one --batch call measures. */
export const MEASURE_BATCH_MAX = 32

export type BatchItem = { ok: true; result: MeasureResult } | { ok: false; error: { code: string; message: string } }

/**
 * v0.1.16: every manifest of a JSON array measured in one invocation (one orchestrator turn instead
 * of N), each answered exactly as `--manifest` would answer it (an ADMIT receipt is written and
 * HMAC-signed per item). One bad manifest is reported in its slot; the rest still measure.
 */
export async function measureBatch(options: Omit<MeasureOptions, 'manifestPath' | 'manifest'> & { manifests: readonly unknown[] }): Promise<BatchItem[]> {
  if (options.manifests.length === 0) throw new CswarmError('USAGE', '--batch needs a non-empty JSON array of manifests')
  if (options.manifests.length > MEASURE_BATCH_MAX) throw new CswarmError('USAGE', `--batch takes at most ${MEASURE_BATCH_MAX} manifests, got ${options.manifests.length}`)
  const out: BatchItem[] = []
  // #36: one mode for every item of the batch, pinned before the first is measured.
  const measurementMode = options.measurementMode ?? pinMeasurementMode(options)
  for (const manifest of options.manifests) {
    const { manifests: _all, ...rest } = options
    try {
      out.push({ ok: true, result: await measureTask({ ...rest, manifest, measurementMode }) })
    } catch (error) {
      out.push({ ok: false, error: { code: error instanceof CswarmError ? error.code : 'INTERNAL_ERROR', message: messageOf(error) } })
    }
  }
  return out
}

export function parseMeasureArgs(argv: readonly string[]): MeasureOptions {
  const options: Partial<MeasureOptions> = {}
  const seen = new Set<string>()
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] as string
    if (seen.has(flag)) throw new CswarmError('USAGE', `${flag} given twice`)
    seen.add(flag)
    const value = (): string => {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) throw new CswarmError('USAGE', `${flag} needs a value`)
      i++
      return next
    }
    switch (flag) {
      case '--manifest':
        options.manifestPath = value()
        break
      case '--batch':
        options.batchPath = value()
        break
      case '--repo':
        options.repo = value()
        break
      case '--commit':
        options.commit = value()
        break
      case '--offline-fallback':
        options.offlineFallback = true
        break
      case '--strict-exact':
        options.strictExact = true
        break
      default:
        throw new CswarmError('USAGE', `unknown argument ${JSON.stringify(flag)}`)
    }
  }
  if ((options.manifestPath === undefined) === (options.batchPath === undefined) || options.repo === undefined) throw new CswarmError('USAGE', 'exactly one of --manifest or --batch, and --repo, are required')
  if (options.strictExact === true && options.offlineFallback === true) {
    throw new CswarmError('USAGE', '--strict-exact and --offline-fallback contradict each other')
  }
  return options as MeasureOptions
}

/** Exit 0 with the JSON report (ADMIT or MUST_SPLIT); 1 on an invalid manifest/file/repo; 2 on bad flags. */
export async function main(argv: readonly string[]): Promise<number> {
  let options: MeasureOptions
  try {
    options = parseMeasureArgs(argv)
  } catch (error) {
    process.stdout.write(`${errorJson(error)}\n`)
    process.stderr.write(`${MEASURE_USAGE}\n`)
    return 2
  }
  try {
    const key = process.env.ANTHROPIC_API_KEY
    if (options.batchPath !== undefined) {
      const { batchPath, ...rest } = options
      const parsed: unknown = JSON.parse(readFileSync(batchPath, 'utf8'))
      const manifests = Array.isArray(parsed) ? parsed : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { manifests?: unknown }).manifests) ? (parsed as { manifests: unknown[] }).manifests : undefined
      if (manifests === undefined) throw new CswarmError('USAGE', '--batch must name a JSON array of manifests (or { "manifests": [...] })')
      const results = await measureBatch({ ...rest, manifests, ...(key === undefined ? {} : { apiKey: key }) })
      process.stdout.write(`${canonicalJson({ ok: results.every(item => item.ok), count: results.length, admitted: results.filter(item => item.ok && item.result.verdict === 'ADMIT').length, results })}\n`)
      return results.every(item => item.ok) ? 0 : 1
    }
    const result = await measureTask({ ...options, ...(key === undefined ? {} : { apiKey: key }) })
    process.stdout.write(`${canonicalJson({ ok: true, ...result })}\n`)
    return 0
  } catch (error) {
    process.stdout.write(`${errorJson(error)}\n`)
    return error instanceof CswarmError && error.code === 'USAGE' ? 2 : 1
  }
}

if (isEntryPoint(import.meta.url, ['measure-task'])) {
  process.exitCode = await main(process.argv.slice(2))
}
