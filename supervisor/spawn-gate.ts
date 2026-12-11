// Mechanical pre-spawn gate: a worker starts only with a free slot, a task that is due (right
// wave, every dependency DONE), a receipt whose HMAC, policy, staging commit and manifest all
// still hold, and the model, effort and tools the policy pins for its tier. Nothing here asks a
// model anything.
import { auditTaskPacket } from '../shared/task-audit'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { extractBudgetManifestPayload, receiptSignedPayload, validateBudgetReceipt } from '../shared/schemas'
import type { BudgetManifestPayload, BudgetPolicy, BudgetReceipt, TaskPacket, WorkerTier } from '../shared/schemas'
import { readBoard, readTaskPackets } from './board-store'
import { verifyPlanBinding } from './plan-binding'
import { workerEffortOf } from './spec-card'
import { planCheckTask } from './plan-check'
import { CswarmError, errnoOf, git, hexDigestsEqual, hmacSha256Hex, loadPolicy, messageOf, readReceiptKey, resolveRepoRoot, specCardSha256 } from './support'

export const DEFAULT_MAX_CONCURRENT_WORKERS = 3

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * What each worker tier runs as; callers may not override it. `effort` is what the Agent SDK is
 * asked for. `policyThinking` is the effort budget-policy.json pins the tier's budget at (its
 * `thinking`, inside policy_hash): the policy must agree with it. Sonnet coders and fixers route one
 * level above their budget pin (`high`): decisive turns waste fewer retries, while the budget, the
 * policy and every signed receipt stay exactly as they were.
 */
export const PINNED_TIERS: Readonly<Record<WorkerTier, { model: string; effort: Effort; policyThinking: Effort }>> = {
  haiku: { model: 'claude-haiku-5-5', effort: 'low', policyThinking: 'low' },
  sonnet: { model: 'claude-sonnet-5-5', effort: 'high', policyThinking: 'medium' },
}

export const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'] as const
export const CODE_WORKER_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'] as const
const FORBIDDEN_FOR_READ_ONLY = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'Agent', 'Task', 'WebFetch', 'WebSearch']
const FORBIDDEN_FOR_CODE = ['MultiEdit', 'NotebookEdit', 'Agent', 'Task', 'WebFetch', 'WebSearch']

export type SpawnRequest = {
  taskId: string
  waveNumber: number
  requestedModel?: string
  requestedEffort?: string
  requestedTools?: readonly string[]
}

export type SpawnLease = {
  readonly taskId: string
  readonly workerId: string
  readonly tier: WorkerTier
  readonly model: string
  readonly effort: Effort
  readonly maxTurns: number
  readonly softCap: number
  readonly hardCap: number
  readonly allowedTools: readonly string[]
  readonly disallowedTools: readonly string[]
  readonly editTargets: readonly string[]
  readonly stagingHead: string
  readonly receipt: BudgetReceipt
  readonly packet: TaskPacket
  /** Frees the slot. Safe to call any number of times. */
  release(): void
  readonly released: boolean
}

export type SpawnGateOptions = {
  repoRoot: string
  maxConcurrentWorkers?: number
  policyPath?: string
}

function fail(code: string, message: string, details?: unknown): never {
  throw new CswarmError(code, message, details)
}

export class SpawnGate {
  readonly repoRoot: string
  readonly maxConcurrentWorkers: number
  private readonly policyPath: string | undefined
  /** task_id -> worker_id (undefined until the packet is read) of every reserved or leased slot. */
  private readonly active = new Map<string, string | undefined>()

  constructor(options: SpawnGateOptions) {
    this.repoRoot = resolveRepoRoot(options.repoRoot)
    const max = options.maxConcurrentWorkers ?? DEFAULT_MAX_CONCURRENT_WORKERS
    if (!Number.isSafeInteger(max) || max < 1) throw new CswarmError('USAGE', `maxConcurrentWorkers must be a positive integer, got ${max}`)
    this.maxConcurrentWorkers = max
    this.policyPath = options.policyPath
  }

  get activeCount(): number {
    return this.active.size
  }

  activeTaskIds(): string[] {
    return [...this.active.keys()].sort()
  }

  /**
   * Reserves a slot synchronously (before any await), then validates. Concurrent calls can never
   * exceed `maxConcurrentWorkers` or run one task or worker twice. Rejects with a CswarmError.
   */
  admit(request: SpawnRequest): Promise<SpawnLease> {
    try {
      this.reserve(request.taskId)
    } catch (error) {
      return Promise.reject(error)
    }
    return this.validate(request).catch((error: unknown) => {
      this.active.delete(request.taskId)
      throw error
    })
  }

  private reserve(taskId: string): void {
    if (typeof taskId !== 'string' || taskId === '') fail('UNKNOWN_TASK', 'a task id is required')
    if (this.active.has(taskId)) fail('DUPLICATE_ACTIVE_TASK', `task ${taskId} already holds a worker slot`)
    if (this.active.size >= this.maxConcurrentWorkers) {
      fail('MAX_CONCURRENCY_EXCEEDED', `${this.active.size} of ${this.maxConcurrentWorkers} worker slots are in use (${this.activeTaskIds().join(', ')})`)
    }
    this.active.set(taskId, undefined)
  }

  private async validate(request: SpawnRequest): Promise<SpawnLease> {
    const { taskId } = request
    const { policy, policyHash } = loadPolicy(this.policyPath)
    const board = readBoard(this.repoRoot)
    const { packets } = readTaskPackets(this.repoRoot)
    const packet = packets.find(item => item.task_id === taskId)
    const record = board.tasks[taskId]
    if (packet === undefined || record === undefined) fail('UNKNOWN_TASK', `task ${taskId} is not on the board`)
    const task = packet
    const progress = record

    // Worker ids: checked and claimed in one synchronous step.
    for (const [otherTask, otherWorker] of this.active) {
      if (otherTask !== taskId && otherWorker === task.worker_id) {
        fail('DUPLICATE_ACTIVE_TASK', `worker ${task.worker_id} is already active for task ${otherTask}`)
      }
    }
    this.active.set(taskId, task.worker_id)

    if (['ABORTING', 'ABORTED', 'DONE', 'FAILED'].includes(board.status)) {
      fail('BOARD_NOT_RUNNING', `the board is ${board.status}; no worker may start`)
    }
    if (progress.status === 'DONE') fail('TASK_ALREADY_COMPLETED', `task ${taskId} is already DONE`)
    if (progress.status === 'ACTIVE' || progress.status === 'VERIFYING') {
      fail('TASK_ALREADY_ACTIVE', `task ${taskId} is ${progress.status} on the board`)
    }
    if (request.waveNumber !== board.wave_number || progress.wave !== board.wave_number) {
      fail('WRONG_WAVE', `task ${taskId} is in wave ${progress.wave}; the board is at wave ${board.wave_number}; the request names wave ${request.waveNumber}`)
    }
    const unmet = task.depends_on.filter(dep => board.tasks[dep]?.status !== 'DONE')
    if (unmet.length > 0) {
      fail('UNMET_DEPENDENCY', `task ${taskId} depends on ${unmet.map(dep => `${dep} (${board.tasks[dep]?.status ?? 'unknown'})`).join(', ')}`, unmet)
    }

    const tier = task.tier
    const tierPolicy = policy[tier]
    const pinned = PINNED_TIERS[tier]
    if (tierPolicy.model !== pinned.model || tierPolicy.thinking !== pinned.policyThinking) {
      fail('POLICY_PIN_VIOLATION', `budget-policy.json pins ${tier} to ${tierPolicy.model}/${tierPolicy.thinking}; it must be ${pinned.model}/${pinned.policyThinking}`)
    }
    if (request.requestedModel !== undefined && request.requestedModel !== pinned.model) {
      fail('MODEL_OVERRIDE_FORBIDDEN', `${tier} workers run ${pinned.model}; ${JSON.stringify(request.requestedModel)} was requested`)
    }
    // v0.1.16 Michelin: a Sonnet task's door type sets its effort (two_way medium; one_way or no card high).
    const effort: Effort = tier === 'sonnet' ? workerEffortOf(task, false) : pinned.effort
    if (request.requestedEffort !== undefined && request.requestedEffort !== effort) {
      fail('EFFORT_OVERRIDE_FORBIDDEN', `${tier} task ${taskId} runs at effort ${effort}; ${JSON.stringify(request.requestedEffort)} was requested`)
    }
    const readOnly = tier === 'haiku'
    if (readOnly && task.edit_targets.length > 0) fail('HAIKU_EDIT_FORBIDDEN', `haiku task ${taskId} lists edit_targets; haiku is read-only`)
    const allowedTools: readonly string[] = readOnly ? READ_ONLY_TOOLS : CODE_WORKER_TOOLS
    if (request.requestedTools !== undefined) {
      const extra = request.requestedTools.filter(tool => !allowedTools.includes(tool))
      if (extra.length > 0) fail('TOOL_OVERRIDE_FORBIDDEN', `${tier} workers may not use ${extra.join(', ')}`, extra)
    }

    // v0.1.16 hermetic bridge: the last check before a worker starts (a packet plan-waves never saw included).
    const audit = auditTaskPacket(task)
    if (audit[0] !== undefined) fail(audit[0].code, audit.map(issue => issue.message).join('; '))
    // v0.1.16 Michelin: the task's spec_card passes the per-task plan check (no card: nothing to check).
    const planIssues = planCheckTask(task, { tasks: packets })
    if (planIssues.length > 0) fail('PLAN_CHECK_FAILED', planIssues.map(issue => `${issue.code}: ${issue.message}`).join('; '))

    const stagingHead = this.stagingHead(board.staging_branch)
    const receipt = await this.verifyReceipt(task, { policy, policyHash, stagingHead })

    let released = false
    const lease: SpawnLease = {
      taskId,
      workerId: task.worker_id,
      tier,
      model: pinned.model,
      effort,
      maxTurns: tierPolicy.maxTurns,
      softCap: tierPolicy.softCap,
      hardCap: tierPolicy.hardCap,
      allowedTools: [...allowedTools],
      disallowedTools: readOnly ? FORBIDDEN_FOR_READ_ONLY : FORBIDDEN_FOR_CODE,
      editTargets: [...task.edit_targets],
      stagingHead,
      receipt,
      packet: task,
      release: () => {
        if (released) return
        released = true
        if (this.active.get(taskId) === task.worker_id) this.active.delete(taskId)
      },
      get released() {
        return released
      },
    }
    return lease
  }

  private stagingHead(stagingBranch: string): string {
    const out = git(this.repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${stagingBranch}^{commit}`])
    const sha = out.stdout.toString('utf8').trim()
    if (out.status !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
      fail('STAGING_BRANCH_MISSING', `refs/heads/${stagingBranch} does not exist: initialize the staging worktree first`)
    }
    return sha
  }

  /**
   * v0.1.16 audit P0-2: the one check every path that reads a planned packet before use runs (wave
   * boundary, NEED_CONTEXT, seam and oversized re-plans; admit runs it with staleness on top): the
   * signed plan binding, then the receipt's HMAC, manifest and spec_card_sha256. Staleness (policy,
   * head, budget caps) is what a re-measure fixes, so it is skipped here.
   */
  async verifyPlannedPacket(task: TaskPacket): Promise<void> {
    await this.verifyReceipt(task, undefined)
  }

  private async verifyReceipt(task: TaskPacket, stale: { policy: BudgetPolicy; policyHash: string; stagingHead: string } | undefined): Promise<BudgetReceipt> {
    const id = task.task_id
    const path = join(this.repoRoot, '.swarm', 'receipts', `${task.receipt_hash}.json`)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      return fail(errnoOf(error) === 'ENOENT' ? 'MISSING_RECEIPT' : 'INVALID_RECEIPT', `task ${id}: cannot read receipt ${path}: ${messageOf(error)}`)
    }
    let receipt: Record<string, unknown>
    try {
      const parsed = JSON.parse(text) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not a JSON object')
      receipt = parsed as Record<string, unknown>
    } catch (error) {
      return fail('INVALID_RECEIPT', `task ${id}: receipt is not valid JSON: ${messageOf(error)}`)
    }
    if (receipt.verdict !== 'ADMIT') fail('RECEIPT_NOT_ADMITTED', `task ${id}: receipt verdict is ${JSON.stringify(receipt.verdict)}, not "ADMIT"`)

    // v0.1.16: a receipt signed before spec_card_sha256 existed cannot vouch for the card; refuse it.
    if (typeof receipt.spec_card_sha256 !== 'string') fail('INVALID_RECEIPT', `task ${id}: receipt ${task.receipt_hash} predates spec_card_sha256 (v0.1.16); re-measure`)
    const keyHex = readReceiptKey(this.repoRoot)
    let expected: string | undefined
    try {
      expected = hmacSha256Hex(
        keyHex,
        receiptSignedPayload({
          git_head: receipt.git_head as string,
          policy_hash: receipt.policy_hash as string,
          manifest: receipt.manifest as BudgetManifestPayload,
          measured_initial: receipt.measured_initial as number,
          verdict: 'ADMIT',
          assumed_upstream_creations: Array.isArray(receipt.assumed_upstream_creations) ? (receipt.assumed_upstream_creations as string[]) : [],
          spec_card_sha256: receipt.spec_card_sha256 as string,
        }),
      )
    } catch {
      expected = undefined
    }
    // Constant-time (timingSafeEqual): the recomputed MAC against the hash the packet names, and the file's own claim.
    const signatureOk =
      expected !== undefined &&
      hexDigestsEqual(expected, task.receipt_hash) &&
      typeof receipt.receipt_hash === 'string' &&
      hexDigestsEqual(receipt.receipt_hash, task.receipt_hash)
    if (!signatureOk) fail('INVALID_RECEIPT_SIGNATURE', `task ${id}: receipt ${task.receipt_hash} fails HMAC-SHA256 verification against .swarm/receipt.key`)
    // v0.1.16 audit P0-2: the packet, its card and its receipt must be the ones planWaves (or the engine's own
    // re-measure) bound; a swapped receipt or an edited title / depends_on / satisfies_outcomes stops here.
    verifyPlanBinding(this.repoRoot, task)

    if (receipt.spec_card_sha256 !== specCardSha256(task.spec_card)) {
      fail('RECEIPT_SPEC_CARD_TAMPERED', `task ${id}: spec_card differs from the card the signed receipt measured (edited, added or removed after measurement); re-measure`)
    }
    // The caps are compared with the policy only at admit: a policy change between waves is re-measured.
    const verdict = validateBudgetReceipt(receipt, stale?.policy)
    if (!verdict.ok) fail('INVALID_RECEIPT', `task ${id}: receipt is malformed: ${verdict.errors.join('; ')}`, verdict.errors)
    const valid = verdict.value
    if (stale !== undefined && valid.policy_hash !== stale.policyHash) fail('STALE_POLICY_HASH', `task ${id}: receipt was measured under policy ${valid.policy_hash}; the policy is now ${stale.policyHash}`)
    if (stale !== undefined && valid.git_head !== stale.stagingHead) {
      fail('STALE_RECEIPT_COMMIT', `task ${id}: receipt was measured at ${valid.git_head}; the staging branch is at ${stale.stagingHead}; re-measure`)
    }
    const payload = extractBudgetManifestPayload(task)
    if (!payload.ok) fail('INVALID_TASK_PACKET', `task ${id}: its budget fields are invalid`, payload.errors)
    if (canonicalJson(valid.manifest) !== canonicalJson(payload.value)) {
      fail('MANIFEST_RECEIPT_MISMATCH', `task ${id}: tier/read_only_refs/edit_targets/contract/verify_cmd differ from the measured manifest`)
    }
    // The receipt's tier is its signed manifest's tier (schema) and that manifest is the packet's: no separate tier compare.
    if (stale !== undefined && valid.measured_initial > stale.policy[task.tier].maxInitial) {
      fail('RECEIPT_OVER_BUDGET', `task ${id}: measured_initial ${valid.measured_initial} exceeds the ${task.tier} maxInitial ${stale.policy[task.tier].maxInitial}`)
    }
    return valid
  }
}
