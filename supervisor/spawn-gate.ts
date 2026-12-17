// Mechanical pre-spawn gate: a worker starts only with a free slot, a task that is due (right
// wave, every dependency DONE), a receipt whose HMAC, policy, staging commit and manifest all
// still hold, and the model, effort and tools the policy pins for its tier. Nothing here asks a
// model anything. v0.2 (#48): the slots are a SlotWindow, so the adaptive window (not a constant 3)
// caps how many workers run; each lease carries its slot's abort signal.
import { auditTaskPacket } from '../shared/task-audit'
import { acceptsWork } from '../shared/status'
import { validateBudgetReceipt } from '../shared/schemas'
import type { BudgetPolicy, BudgetReceipt, TaskPacket, WorkerTier } from '../shared/schemas'
import { readBoard } from './board-store'
import { loadVerifiedPackets } from './packet-store'
import { workerEffortOf } from './spec-card'
import { planCheckTask } from './plan-check'
import { repoImportsOf, repoOneWaySignals, repoRefactorDoorSignals } from './plan-prep'
import { CswarmError, git, loadPolicy, resolveRepoRoot } from './support'
import { DEFAULT_MAX_SLOTS, SlotWindow } from './schedule/slots'
import { attemptWorkerId } from './worktree-manager'

export const DEFAULT_MAX_CONCURRENT_WORKERS = DEFAULT_MAX_SLOTS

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
  /**
   * v0.2 E4.2 (#40): the task's worker attempt (1-based, from the task machine). With it the lease's
   * worker is attempt-scoped, `<task>.a<attempt>`, and so is its packet's worker_id and worktree:
   * a re-run never collides with an earlier attempt's leftovers. Omitted: the plan's worker id.
   */
  attempt?: number
}

export type SpawnLease = {
  readonly taskId: string
  readonly workerId: string
  /** The attempt the request named (E4.2); undefined for a lease on the plan's worker id. */
  readonly attempt?: number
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
  /** The slot's abort signal (SlotWindow.abort / abortAll). */
  readonly signal: AbortSignal
  /** Frees the slot. Safe to call any number of times. */
  release(): void
  readonly released: boolean
}

export type SpawnGateOptions = {
  repoRoot: string
  /** max_slots: the most the adaptive window may grow to (default 3). Not with `slots` (USAGE). */
  maxConcurrentWorkers?: number
  /**
   * A slot window to share with the scheduler, which only records merges, failures and rate limits
   * (and may abort) on it. The gate is the only party that acquires or releases its slots. Not with
   * `maxConcurrentWorkers` (USAGE): the window's own max_slots applies.
   */
  slots?: SlotWindow
  policyPath?: string
}

function fail(code: string, message: string, details?: unknown): never {
  throw new CswarmError(code, message, details)
}

export class SpawnGate {
  readonly repoRoot: string
  /** The adaptive window: it, not a constant, decides how many workers may hold a slot. */
  readonly slots: SlotWindow
  private readonly policyPath: string | undefined
  /** task_id -> worker_id (undefined until the packet is read) of every reserved or leased slot. */
  private readonly active = new Map<string, string | undefined>()

  constructor(options: SpawnGateOptions) {
    this.repoRoot = resolveRepoRoot(options.repoRoot)
    if (options.slots !== undefined && options.maxConcurrentWorkers !== undefined) {
      throw new CswarmError('USAGE', 'pass either slots or maxConcurrentWorkers, not both: a shared window carries its own max_slots')
    }
    this.slots = options.slots ?? new SlotWindow(options.maxConcurrentWorkers === undefined ? {} : { maxSlots: options.maxConcurrentWorkers })
    this.policyPath = options.policyPath
  }

  /** max_slots: the ceiling of the window. */
  get maxConcurrentWorkers(): number {
    return this.slots.maxSlots
  }

  get activeCount(): number {
    return this.active.size
  }

  activeTaskIds(): string[] {
    return [...this.active.keys()].sort()
  }

  /**
   * Reserves a slot synchronously (before any await), then validates. Concurrent calls can never
   * exceed the slot window or run one task or worker twice. Rejects with a CswarmError.
   */
  admit(request: SpawnRequest): Promise<SpawnLease> {
    let signal: AbortSignal
    try {
      signal = this.reserve(request.taskId)
    } catch (error) {
      return Promise.reject(error)
    }
    return this.validate(request, signal).catch((error: unknown) => {
      this.active.delete(request.taskId)
      this.slots.release(request.taskId)
      throw error
    })
  }

  private reserve(taskId: string): AbortSignal {
    if (typeof taskId !== 'string' || taskId === '') fail('UNKNOWN_TASK', 'a task id is required')
    if (this.active.has(taskId)) fail('DUPLICATE_ACTIVE_TASK', `task ${taskId} already holds a worker slot`)
    // The window's own checks (duplicate, full) throw DUPLICATE_ACTIVE_TASK / MAX_CONCURRENCY_EXCEEDED.
    const { signal } = this.slots.acquire(taskId)
    this.active.set(taskId, undefined)
    return signal
  }

  private async validate(request: SpawnRequest, signal: AbortSignal): Promise<SpawnLease> {
    const { taskId } = request
    const { policy, policyHash } = loadPolicy(this.policyPath)
    const board = readBoard(this.repoRoot)
    // v0.1.16 audit P0-2: every packet is verified (receipt, signed plan binding, card, manifest) on load.
    const { packets, receipts } = loadVerifiedPackets(this.repoRoot, board)
    const packet = packets.find(item => item.task_id === taskId)
    const record = board.tasks[taskId]
    if (packet === undefined || record === undefined) fail('UNKNOWN_TASK', `task ${taskId} is not on the board`)
    // E4.2 (#40): an attempt's lease works in its own `<task>.a<attempt>` worktree and branch.
    // Every check below reads the verified packet; only the lease carries the attempt's worker.
    const task = packet
    const workerId = request.attempt === undefined ? task.worker_id : attemptWorkerId(taskId, request.attempt)
    const leased: TaskPacket = workerId === task.worker_id ? task : { ...task, worker_id: workerId, worktree: `.swarm/wt/${workerId}` }
    const progress = record

    // Worker ids: checked and claimed in one synchronous step.
    for (const [otherTask, otherWorker] of this.active) {
      if (otherTask !== taskId && otherWorker === workerId) {
        fail('DUPLICATE_ACTIVE_TASK', `worker ${workerId} is already active for task ${otherTask}`)
      }
    }
    this.active.set(taskId, workerId)

    if (!acceptsWork(board.status)) {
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
    // v0.1.16 audit: the repo's 1-hop imports, so an import seam is checked too (on the depends_on
    // graph, not the board's waves: #69); W1-A r2: the edited files' content signals, so the door check runs here as in plan_waves.
    const planIssues = planCheckTask(task, { tasks: packets, importsOf: repoImportsOf(this.repoRoot), oneWaySignals: repoOneWaySignals(this.repoRoot), refactorDoorSignals: repoRefactorDoorSignals(this.repoRoot) })
    if (planIssues.length > 0) fail('PLAN_CHECK_FAILED', planIssues.map(issue => `${issue.code}: ${issue.message}`).join('; '))

    const stagingHead = this.stagingHead(board.staging_branch)
    // Yield once, where admit used to await its receipt read: a sibling of another tier is not starved behind it.
    await new Promise(resolve => setImmediate(resolve))
    const receipt = this.checkStaleness(task, receipts.get(taskId) as BudgetReceipt, { policy, policyHash, stagingHead })

    let released = false
    const lease: SpawnLease = {
      taskId,
      workerId,
      ...(request.attempt === undefined ? {} : { attempt: request.attempt }),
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
      packet: leased,
      signal,
      release: () => {
        if (released) return
        released = true
        if (this.active.get(taskId) === workerId) {
          this.active.delete(taskId)
          this.slots.release(taskId)
        }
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

  /** What a re-measure fixes, checked only at admit: the caps, the policy hash and the staging head. */
  private checkStaleness(task: TaskPacket, receipt: BudgetReceipt, stale: { policy: BudgetPolicy; policyHash: string; stagingHead: string }): BudgetReceipt {
    const id = task.task_id
    // v0.2 (#34): the policy hash is compared before the receipt's numbers are held to the current policy,
    // so a receipt signed under an older policy (other caps or reserve) is told to re-measure, not "malformed".
    const shape = validateBudgetReceipt(receipt)
    if (!shape.ok) fail('INVALID_RECEIPT', `task ${id}: receipt is malformed: ${shape.errors.join('; ')}`, shape.errors)
    if (shape.value.policy_hash !== stale.policyHash) {
      fail('STALE_POLICY_HASH', `task ${id}: receipt was measured under policy ${shape.value.policy_hash}; the policy is now ${stale.policyHash}; re-measure the task under the current budget policy`)
    }
    const verdict = validateBudgetReceipt(receipt, stale.policy)
    if (!verdict.ok) fail('INVALID_RECEIPT', `task ${id}: receipt is malformed: ${verdict.errors.join('; ')}`, verdict.errors)
    const valid = verdict.value
    if (valid.git_head !== stale.stagingHead) {
      fail('STALE_RECEIPT_COMMIT', `task ${id}: receipt was measured at ${valid.git_head}; the staging branch is at ${stale.stagingHead}; re-measure`)
    }
    // The receipt's tier is its signed manifest's tier (schema) and that manifest is the packet's: no separate tier compare.
    if (valid.measured_initial > stale.policy[task.tier].maxInitial) {
      fail('RECEIPT_OVER_BUDGET', `task ${id}: measured_initial ${valid.measured_initial} exceeds the ${task.tier} maxInitial ${stale.policy[task.tier].maxInitial}`)
    }
    return valid
  }
}
