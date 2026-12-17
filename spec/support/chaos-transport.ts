// v0.2 E12.1 (#90) · a seeded chaos transport (design §3.13). It wraps a healthy AgentTransport
// (ScriptedTransport by default) and, per call, injects one of the failures the revamp must handle:
// a stalled or endless stream (stopped by the real #18 agent activity on a virtual clock), 429 / 529,
// a usage window, a network error, turn exhaustion, a partial result, malformed JSON, a wrong-file
// edit or a failing verify. The fault of a call is a pure function of (seed, role, agentRunId, nth
// call of that id): the same seed gives the same schedule whatever order concurrent calls arrive in.
// It never calls a model and never reaches the network.

import { createHash } from 'node:crypto'
import { join } from 'node:path'

import type { TaskPacket } from '../../shared/schemas'
import type { ActivityClock } from '../../supervisor/runtime/activity'
import { agentActivityLimits, runAgentActivity, stopText, untilAborted } from '../../supervisor/runtime/agent-activity'
import { buildLedgerEntry } from '../../supervisor/transport'
import type { AgentTransport, AgentTransportRequest, AgentTransportResult, VerifyRecord } from '../../supervisor/transport'
import { ScriptedTransport, capsOf, reviewPacket, writeText } from '../engine-fixtures'

/** Every fault, in the fixed order the schedule draws them in. */
export const CHAOS_FAULTS = [
  'stream_idle',
  'deadline',
  'rate_limit_429',
  'overloaded_529',
  'usage_window',
  'network_error',
  'turn_exhaustion',
  'partial_result',
  'malformed_json',
  'wrong_file_edit',
  'failing_verify',
] as const

export type ChaosFault = (typeof CHAOS_FAULTS)[number]
export type ChaosRoleKind = 'orchestrator' | 'worker' | 'reviewer'
/** The probability of each fault on one call, each in [0, 1], summing to at most 1. */
export type ChaosRates = Partial<Record<ChaosFault, number>>

/** Faults that act on a task's worktree: workers only. */
const WORKER_ONLY: ReadonlySet<ChaosFault> = new Set(['wrong_file_edit', 'failing_verify'])

export type ChaosTransportOptions = {
  seed: string | number
  /** Fault rates per role; a role left out never faults. */
  rates: Partial<Record<ChaosRoleKind, ChaosRates>>
  /**
   * The healthy behaviour of a call that draws no fault (and the work under a partial result or malformed
   * JSON). Default: a ScriptedTransport whose orchestrator answers PLANNED, workers doneWorker, reviewers PASS.
   */
  base?: AgentTransport
  /** The clock the activity stops run on (stall detection only, never a result's times). Default: a VirtualClock. */
  clock?: ActivityClock
}

export type ChaosRecord = { agentRunId: string; role: ChaosRoleKind; nth: number; fault: ChaosFault | 'none' }

/** Epoch of the default virtual clock and of every call's own timeline. */
export const CHAOS_EPOCH_MS = Date.parse('2026-01-01T00:00:00.000Z')

/** A call's start falls within this span after CHAOS_EPOCH_MS, by a seeded draw. */
export const CHAOS_TIMELINE_SPAN_MS = 24 * 3600_000

/** The virtual length of one streamed turn on a call's timeline. */
const TURN_MS = 1_000

/**
 * A call's own seeded timeline: its start is drawn from (seed, role, agentRunId, nth), never read from
 * a shared clock, so ledger times and usage-window resets do not depend on when other calls ran.
 */
export type ChaosTimeline = { startMs: number }

export function chaosTimeline(seed: string | number, role: ChaosRoleKind, agentRunId: string, nth: number): ChaosTimeline {
  // Whole seconds, as a usage-window reset is stated in epoch seconds.
  return { startMs: CHAOS_EPOCH_MS + Math.floor(chaosDraw(seed, role, agentRunId, nth, 'start') * (CHAOS_TIMELINE_SPAN_MS / 1000)) * 1000 }
}

export function roleKindOf(request: Pick<AgentTransportRequest, 'role'>): ChaosRoleKind {
  return request.role === 'opus_orchestrator' ? 'orchestrator' : request.role === 'opus_reviewer' ? 'reviewer' : 'worker'
}

/** Uniform in [0, 1) from a hash of the parts: the seeded, order-independent draw. */
export function chaosDraw(seed: string | number, ...parts: Array<string | number>): number {
  const digest = createHash('sha256').update([String(seed), ...parts.map(String)].join('\0')).digest()
  return digest.readUIntBE(0, 6) / 2 ** 48
}

export function validateRates(rates: ChaosTransportOptions['rates']): void {
  for (const [role, table] of Object.entries(rates)) {
    if (!['orchestrator', 'worker', 'reviewer'].includes(role)) throw new Error(`chaos: unknown role ${role}`)
    let sum = 0
    for (const [fault, rate] of Object.entries(table ?? {})) {
      if (!(CHAOS_FAULTS as readonly string[]).includes(fault)) throw new Error(`chaos: unknown fault ${fault}`)
      if (WORKER_ONLY.has(fault as ChaosFault) && role !== 'worker') throw new Error(`chaos: ${fault} is a worker-only fault`)
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1) throw new Error(`chaos: rate of ${fault} must be in [0, 1]`)
      sum += rate
    }
    if (sum > 1 + 1e-9) throw new Error(`chaos: ${role} fault rates sum to ${sum}, more than 1`)
  }
}

/** The fault a draw `u` selects from a rate table (CHAOS_FAULTS order), or 'none'. */
export function faultOf(rates: ChaosRates | undefined, u: number): ChaosFault | 'none' {
  let edge = 0
  for (const fault of CHAOS_FAULTS) {
    edge += rates?.[fault] ?? 0
    if (u < edge) return fault
  }
  return 'none'
}

type Timer = { at: number; seq: number; resolve: () => void }

/** The longest delay a Node timer takes: the runtime's "never" deadline (MAX_TIMER_MS in supervisor/runtime). */
const NEVER_MS = 2_147_483_647

/**
 * A clock that advances itself: once the event loop is otherwise quiet, it jumps to the earliest
 * pending sleep and wakes it. A stalled stream's idle window lapses at once, in timer order.
 */
export class VirtualClock implements ActivityClock {
  private t: number
  private seq = 0
  private timers: Timer[] = []
  private pumping = false

  constructor(start = CHAOS_EPOCH_MS) {
    this.t = start
  }

  now(): number {
    return this.t
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted === true) return reject(signal.reason)
      // #162: a sleep of NEVER_MS or more is the runtime's "no deadline" (runWithTransientRetry and
      // runActivity's MAX_TIMER_MS). The clock never jumps to it: otherwise real I/O inside an attempt
      // (an awaited git) leaves the loop quiet and that sentinel deadline fires. It only ends by abort.
      if (ms >= NEVER_MS) {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        return
      }
      const timer: Timer = { at: this.t + Math.max(0, ms), seq: this.seq++, resolve }
      this.timers.push(timer)
      signal?.addEventListener(
        'abort',
        () => {
          this.timers = this.timers.filter(other => other !== timer)
          reject(signal.reason)
        },
        { once: true },
      )
      this.pump()
    })
  }

  private pump(): void {
    if (this.pumping) return
    this.pumping = true
    const quiet = (n: number): void => {
      if (n > 0) return void setImmediate(() => quiet(n - 1))
      this.pumping = false
      const due = [...this.timers].sort((a, b) => a.at - b.at || a.seq - b.seq)[0]
      if (due === undefined) return
      this.timers = this.timers.filter(other => other !== due)
      this.t = Math.max(this.t, due.at)
      due.resolve()
      if (this.timers.length > 0) this.pump()
    }
    quiet(3)
  }
}

/** The transient error texts, as the SDK and CLI word them. */
export const CHAOS_ERROR_TEXT = {
  rate_limit_429: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}',
  overloaded_529: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  network_error: 'Connection error: fetch failed (ECONNRESET)',
  turn_exhaustion: 'Reached maximum number of turns',
  partial_result: 'stream ended prematurely: premature close',
} as const

const USAGE_WINDOW_MS = 5 * 3600_000

export class ChaosTransport implements AgentTransport {
  /** Every call's fault, in arrival order. */
  readonly records: ChaosRecord[] = []
  readonly clock: ActivityClock
  private readonly base: AgentTransport
  private readonly counts = new Map<string, number>()

  constructor(private readonly options: ChaosTransportOptions) {
    validateRates(options.rates)
    this.base =
      options.base ??
      new ScriptedTransport({
        orchestrator: () => ({ packet: { status: 'PLANNED', total_waves: 1, task_ids: [] }, planned: true }),
        reviewer: request => ({ packet: reviewPacket(request, 'PASS') }),
      })
    this.clock = options.clock ?? new VirtualClock()
  }

  /** The fault the nth call of an agent run draws: a pure function of the seed and rates. */
  faultFor(request: Pick<AgentTransportRequest, 'role' | 'agentRunId'>, nth: number): ChaosFault | 'none' {
    const kind = roleKindOf(request)
    return faultOf(this.options.rates[kind], chaosDraw(this.options.seed, kind, request.agentRunId, nth))
  }

  /** Each fault, counted over the records. */
  tally(): Record<ChaosFault | 'none', number> {
    const out = Object.fromEntries([...CHAOS_FAULTS, 'none'].map(fault => [fault, 0])) as Record<ChaosFault | 'none', number>
    for (const record of this.records) out[record.fault]++
    return out
  }

  async runAgent(request: AgentTransportRequest): Promise<AgentTransportResult> {
    const nth = (this.counts.get(request.agentRunId) ?? 0) + 1
    this.counts.set(request.agentRunId, nth)
    const role = roleKindOf(request)
    let fault = this.faultFor(request, nth)
    // A worker-only fault on a run with no task to edit (a haiku read) falls back to a healthy run.
    if (WORKER_ONLY.has(fault as ChaosFault) && (request.task === undefined || request.task.edit_targets.length === 0)) fault = 'none'
    this.records.push({ agentRunId: request.agentRunId, role, nth, fault })
    const turns = 1 + Math.floor(chaosDraw(this.options.seed, role, request.agentRunId, nth, 'turns') * 3)
    const timeline = chaosTimeline(this.options.seed, role, request.agentRunId, nth)
    switch (fault) {
      case 'none':
        return this.restamp(await this.base.runAgent(request), timeline, turns)
      case 'stream_idle':
      case 'deadline':
        return this.stopped(request, fault, turns, timeline)
      case 'rate_limit_429':
      case 'overloaded_529':
      case 'network_error':
      case 'turn_exhaustion':
        return this.failed(request, CHAOS_ERROR_TEXT[fault], turns, timeline)
      case 'usage_window': {
        const reset = Math.floor((timeline.startMs + turns * TURN_MS + USAGE_WINDOW_MS) / 1000)
        return this.failed(request, `Claude AI usage limit reached|${reset}`, turns, timeline)
      }
      case 'partial_result': {
        // The work happened (edits land), but the stream broke before the final result.
        const done = await this.base.runAgent(request)
        return { ...this.failed(request, CHAOS_ERROR_TEXT.partial_result, turns, timeline), finalText: done.finalText.slice(0, Math.floor(done.finalText.length / 2)) }
      }
      case 'malformed_json': {
        const done = this.restamp(await this.base.runAgent(request), timeline, turns)
        const text = done.finalText === '' ? '{"status":' : done.finalText.slice(0, Math.max(1, done.finalText.length - 2)).replace(/"(\w+)":/, '$1:')
        const { packet: _dropped, ...rest } = done
        return { ...rest, finalText: text }
      }
      case 'wrong_file_edit':
        return this.wrongFileEdit(request, request.task as TaskPacket, turns, timeline)
      case 'failing_verify':
        return this.failingVerify(request, request.task as TaskPacket, turns, timeline)
    }
  }

  /** A base result's ledger times, moved onto the call's own timeline. */
  private restamp(result: AgentTransportResult, timeline: ChaosTimeline, turns: number): AgentTransportResult {
    const entry = result.ledgerEntry
    return {
      ...result,
      ledgerEntry: {
        ...entry,
        started_at: new Date(timeline.startMs).toISOString(),
        ...(entry.finished_at === undefined ? {} : { finished_at: new Date(timeline.startMs + turns * TURN_MS).toISOString() }),
      },
    }
  }

  /** `elapsedMs`: the call's virtual length (its turns, or the activity window that stopped it). */
  private ledger(request: AgentTransportRequest, turns: number, lifecycle: 'DONE' | 'FAILED' | 'ABORTED', timeline: ChaosTimeline, elapsedMs = turns * TURN_MS) {
    const { softCap, hardCap } = capsOf(request.prompt.tier)
    return buildLedgerEntry({
      request,
      counts: { fresh_input_tokens: 1_000 * turns, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 * turns },
      source: lifecycle === 'DONE' ? 'RECONCILED_MODEL_USAGE' : 'PARTIAL_ON_ABORT',
      lifecycle,
      turns,
      peak: 1_000 * turns,
      softCap,
      hardCap,
      ...(request.maxTurns === undefined ? {} : { maxTurns: request.maxTurns }),
      startedAt: new Date(timeline.startMs).toISOString(),
      finishedAt: new Date(timeline.startMs + elapsedMs).toISOString(),
    })
  }

  private roleExtras(request: AgentTransportRequest): Partial<AgentTransportResult> {
    return {
      ...(request.role === 'sonnet_coder' ? { verifyRuns: [] } : {}),
      ...(request.role === 'opus_orchestrator' ? { admitted: [], planned: false } : {}),
    }
  }

  private failed(request: AgentTransportRequest, error: string, turns: number, timeline: ChaosTimeline): AgentTransportResult {
    return { outcome: 'FAILED', finalText: '', ledgerEntry: this.ledger(request, turns, 'FAILED', timeline), ...this.roleExtras(request), error }
  }

  /**
   * The stream yields `turns` messages, then stalls (stream_idle) or keeps beating forever (deadline).
   * The real #18 agent activity stops it on the role's idle window or deadline.
   */
  private async stopped(request: AgentTransportRequest, fault: 'stream_idle' | 'deadline', turns: number, timeline: ChaosTimeline): Promise<AgentTransportResult> {
    const limits = agentActivityLimits(request.role)
    const clock = this.clock
    const gapMs = Math.max(1, Math.floor(limits.idleMs / 2))
    const activity = await runAgentActivity({ key: request.agentRunId, ...limits, clock }, async ctx => {
      const stream = (async function* () {
        for (let n = 0; fault === 'deadline' || n < turns; n++) {
          if (fault === 'deadline') {
            try {
              await clock.sleep(gapMs, ctx.signal)
            } catch {
              return
            }
          }
          yield n
        }
        await new Promise<never>(() => {})
      })()
      let seen = 0
      for await (const _ of untilAborted(stream, ctx.signal)) {
        ctx.heartbeat()
        seen++
      }
      return seen
    })
    const stop = activity.stopped
    if (stop === undefined) throw new Error(`chaos: the ${fault} stream was never stopped`)
    return {
      outcome: 'ABORTED',
      finalText: '',
      // The stop's own window is the call's virtual length: the shared clock is never read for times.
      ledgerEntry: this.ledger(request, activity.value, 'ABORTED', timeline, stop.code === 'ACTIVITY_IDLE' ? limits.idleMs : limits.deadlineMs),
      ...this.roleExtras(request),
      error: stopText(stop),
      activityStop: stop,
    }
  }

  /** Writes a stray file instead of the edit targets, then claims DONE on the targets. */
  private wrongFileEdit(request: AgentTransportRequest, task: TaskPacket, turns: number, timeline: ChaosTimeline): AgentTransportResult {
    const stray = `chaos-stray-${task.task_id}.txt`
    writeText(join(request.cwd, stray), `chaos edit for ${task.task_id}\n`)
    const packet = { status: 'DONE', files_changed: task.edit_targets, verify: { cmd: task.verify_cmd, exit_code: task.verify_cmd === '' ? null : 0, passed: true, summary: 'ok' }, notes: 'implemented' }
    return { outcome: 'COMPLETED', finalText: JSON.stringify(packet), packet, ledgerEntry: this.ledger(request, turns, 'DONE', timeline), ...this.roleExtras(request) }
  }

  /** Edits nothing, so the task's verify really fails; reports the failing run. */
  private failingVerify(request: AgentTransportRequest, task: TaskPacket, turns: number, timeline: ChaosTimeline): AgentTransportResult {
    const run: VerifyRecord = {
      cmd: task.verify_cmd,
      exitCode: 1,
      passed: false,
      excerpt: 'chaos: verify failed',
      logPath: '',
      fingerprint: createHash('sha256').update(`chaos-verify:${task.task_id}`).digest('hex'),
    }
    const packet = { status: 'DONE', files_changed: task.edit_targets, verify: { cmd: task.verify_cmd, exit_code: 1, passed: false, summary: 'verify failed' }, notes: 'verify still fails' }
    return {
      outcome: 'COMPLETED',
      finalText: JSON.stringify(packet),
      packet,
      ledgerEntry: this.ledger(request, turns, 'DONE', timeline),
      ...this.roleExtras(request),
      ...(request.role === 'sonnet_coder' ? { verifyRuns: [run] } : {}),
    }
  }
}
