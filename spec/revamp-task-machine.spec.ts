// v0.2 E4.1 (#39) · the task state machine and typed task outcomes (design §3.8). Every task move is a
// TASK_TRANSITION event the one task table allows; the projection replays the moves into each task's
// status, attempt and retry-ladder step. No model, no network.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { CswarmEvent } from '../shared/events'
import { TASK_LADDER_STEPS, TASK_OUTCOME_TYPES, TASK_STATUSES } from '../shared/status'
import type { TaskOutcome, TaskOutcomeType, TaskState } from '../shared/status'
import { openTaskMachine, TASK_TRANSITION_KIND } from '../supervisor/exec/task-machine'
import type { TaskEventSink } from '../supervisor/exec/task-machine'
import { boardLogDir, projectBoardLog } from '../supervisor/board-store'
import { openEventLog, readEventLog } from '../supervisor/kernel/log'
import { BOARD_WRITE_KIND, project } from '../supervisor/kernel/project'
import { expectFailure, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function logDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cswarm-task-machine-'))
  dirs.push(dir)
  return dir
}

/** The design's task table (§3.1), written out independently of shared/status.ts: from -> legal next statuses. */
const TASK_TABLE: Record<string, string[]> = {
  QUEUED: ['READY', 'CANCELLED'],
  READY: ['RUNNING', 'CANCELLED'],
  RUNNING: ['GATED', 'RETRYING', 'REDECOMPOSING', 'QUARANTINED', 'NEEDS_USER', 'CANCELLED'],
  GATED: ['IN_QUEUE', 'RETRYING', 'REDECOMPOSING', 'QUARANTINED', 'NEEDS_USER', 'CANCELLED'],
  IN_QUEUE: ['MERGED', 'RETRYING', 'CANCELLED'],
  RETRYING: ['READY', 'QUARANTINED', 'CANCELLED'],
  REDECOMPOSING: ['CANCELLED', 'QUARANTINED', 'NEEDS_USER'],
  QUARANTINED: ['QUEUED'],
  NEEDS_USER: ['QUEUED'],
  MERGED: [],
  CANCELLED: [],
}

/** The status each outcome moves a task to, written out independently. */
const TARGET: Record<TaskOutcomeType, string> = {
  PLANNED: 'QUEUED',
  REQUEUED: 'QUEUED',
  DEPS_MERGED: 'READY',
  RETRY_READY: 'READY',
  STARTED: 'RUNNING',
  WORKER_FINISHED: 'GATED',
  GATES_PASSED: 'IN_QUEUE',
  MERGED: 'MERGED',
  INTERRUPTED: 'RETRYING',
  RETRY_SAME_WORKTREE: 'RETRYING',
  RETRY_FRESH: 'RETRYING',
  REDECOMPOSE: 'REDECOMPOSING',
  QUARANTINE: 'QUARANTINED',
  ASK_USER: 'NEEDS_USER',
  SPLIT: 'CANCELLED',
  CANCEL: 'CANCELLED',
}

const FAILURE = { class: 'TASK_FAULT', code: 'VERIFY_FAILED', digest: 'npm test: 2 failing' } as const

/** A well-formed outcome of each type. */
function outcomeOf(type: TaskOutcomeType, n = 0): TaskOutcome {
  switch (type) {
    case 'STARTED':
      return { type, worker_id: `T1.a${n}` }
    case 'MERGED':
      return { type, commit: 'c'.repeat(40) }
    case 'SPLIT':
      return { type, children: ['T1-1', 'T1-2'] }
    case 'CANCEL':
    case 'REQUEUED':
      return { type, reason: 'redrive' }
    case 'INTERRUPTED':
      return { type, reason: 'restart' }
    case 'RETRY_SAME_WORKTREE':
    case 'RETRY_FRESH':
    case 'REDECOMPOSE':
    case 'QUARANTINE':
    case 'ASK_USER':
      return { type, failure: { ...FAILURE } }
    default:
      return { type } as TaskOutcome
  }
}

/** A sink that keeps the events in memory, stamping seq like the log. */
function memorySink(): TaskEventSink & { events: CswarmEvent[] } {
  const events: CswarmEvent[] = []
  return {
    events,
    append(input) {
      const event = { seq: events.length + 1, at: '2026-12-17T00:00:00Z', run_id: 'run-1', v: 2, data: {}, ...input } as CswarmEvent
      events.push(event)
      return event
    },
  }
}

function prng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

/**
 * A random outcome type: three times in four one whose target the table allows from `status` (so
 * walks go deep: CANCEL alone would end most of them early), else any type.
 */
function randomType(rand: () => number, status: string | undefined): TaskOutcomeType {
  const all = TASK_OUTCOME_TYPES
  const fitting = all.filter(type => (status === undefined ? type === 'PLANNED' : TASK_TABLE[status]!.includes(TARGET[type])) && type !== 'CANCEL')
  const list = rand() < 0.75 && fitting.length > 0 ? fitting : all
  return list[Math.floor(rand() * list.length)]!
}

function ladderOf(state: TaskState | undefined): [string, number, number] | undefined {
  return state === undefined ? undefined : [state.status, state.attempt, state.ladder_step]
}

describe('every task transition is a TASK_TRANSITION event the table allows', () => {
  it('climbs the ladder through a real log; the projection shows each step and attempt', { timeout: 30_000 }, () => {
    const dir = logDir()
    const log = openEventLog(dir, { runId: 'run-1' })
    const machine = openTaskMachine(log)
    const path: TaskOutcomeType[] = [
      'PLANNED', 'DEPS_MERGED', 'STARTED', 'WORKER_FINISHED', 'RETRY_SAME_WORKTREE',
      'RETRY_READY', 'STARTED', 'RETRY_FRESH', 'RETRY_READY', 'STARTED', 'WORKER_FINISHED', 'GATES_PASSED', 'MERGED',
    ]
    const seen = path.map((type, i) => ladderOf(machine.apply('T1', outcomeOf(type, i))))
    log.close()
    expect(seen.at(4)).toEqual(['RETRYING', 1, 1])
    expect(seen.at(7)).toEqual(['RETRYING', 2, 2])
    expect(seen.at(-1)).toEqual(['MERGED', 3, 2])

    const events = [...readEventLog(dir)]
    expect(events.map(event => event.kind)).toEqual(Array(path.length).fill(TASK_TRANSITION_KIND))
    expect(events.map(event => [event.data.from, event.data.to])).toEqual(
      events.map((event, i) => [i === 0 ? null : events[i - 1]!.data.to, event.data.to]),
    )
    for (const event of events.slice(1)) expect(TASK_TABLE[event.data.from as string]).toContain(event.data.to)

    const projected = project(events).task_states.T1
    expect(projected).toMatchObject({ status: 'MERGED', attempt: 3, ladder_step: 2, ladder: 'RETRY_FRESH', failure: FAILURE, transitions: path.length })
    expect(openTaskMachine(memorySink(), events).state('T1')).toEqual(projected)
  })

  it('refuses an illegal move with INVARIANT and writes nothing', async () => {
    const sink = memorySink()
    const machine = openTaskMachine(sink)
    machine.apply('T1', outcomeOf('PLANNED'))
    await expectFailure(() => machine.apply('T1', outcomeOf('STARTED')), 'INVARIANT', 'INVARIANT')
    await expectFailure(() => machine.apply('T1', outcomeOf('PLANNED')), 'INVARIANT', 'INVARIANT')
    await expectFailure(() => machine.apply('T2', outcomeOf('DEPS_MERGED')), 'INVARIANT', 'INVARIANT')
    expect(sink.events).toHaveLength(1)
    expect(machine.state('T1')?.status).toBe('QUEUED')
    expect(machine.state('T2')).toBeUndefined()
  })

  it('an outcome moves only from its own sources, and never in place', async () => {
    const machine = openTaskMachine(memorySink())
    for (const type of ['PLANNED', 'DEPS_MERGED', 'STARTED', 'RETRY_SAME_WORKTREE'] as const) machine.apply('T1', outcomeOf(type))
    // RETRYING -> READY is in the table, but only RETRY_READY takes it, not DEPS_MERGED.
    await expectFailure(() => machine.apply('T1', outcomeOf('DEPS_MERGED')), 'INVARIANT', 'INVARIANT')
    // RETRYING -> RETRYING: no move in place.
    await expectFailure(() => machine.apply('T1', outcomeOf('RETRY_FRESH')), 'INVARIANT', 'INVARIANT')
    // SPLIT ends only a re-decomposing parent.
    await expectFailure(() => machine.apply('T1', outcomeOf('SPLIT')), 'INVARIANT', 'INVARIANT')
    expect(machine.state('T1')?.status).toBe('RETRYING')
  })

  it('the ladder never steps down until a requeue, and attempts never repeat', async () => {
    const machine = openTaskMachine(memorySink())
    for (const type of ['PLANNED', 'DEPS_MERGED', 'STARTED', 'RETRY_FRESH', 'RETRY_READY', 'STARTED'] as const) machine.apply('T1', outcomeOf(type))
    await expectFailure(() => machine.apply('T1', outcomeOf('RETRY_SAME_WORKTREE')), 'INVARIANT', 'INVARIANT')
    expect(machine.state('T1')?.failure).toEqual(FAILURE)
    const quarantined = { class: 'SYSTEMIC', code: 'BASE_RED', digest: 'base fails' } as const
    machine.apply('T1', { type: 'QUARANTINE', failure: quarantined })
    expect(ladderOf(machine.state('T1'))).toEqual(['QUARANTINED', 2, TASK_LADDER_STEPS.indexOf('QUARANTINE')])
    expect(machine.state('T1')?.failure).toEqual(quarantined)
    // The last failure stays until a requeue clears it, and a later failure sets it again.
    machine.apply('T1', outcomeOf('REQUEUED'))
    expect(machine.state('T1')).not.toHaveProperty('failure')
    for (const type of ['DEPS_MERGED', 'STARTED'] as const) machine.apply('T1', outcomeOf(type))
    expect(machine.state('T1')).not.toHaveProperty('failure')
    machine.apply('T1', outcomeOf('RETRY_SAME_WORKTREE'))
    expect(ladderOf(machine.state('T1'))).toEqual(['RETRYING', 3, 1])
    expect(machine.state('T1')?.failure).toEqual(FAILURE)
  })

  it('#52: a restart (INTERRUPTED) keeps the ladder step, and the next attempt takes a new number', async () => {
    const machine = openTaskMachine(memorySink())
    for (const type of ['PLANNED', 'DEPS_MERGED', 'STARTED'] as const) machine.apply('T1', outcomeOf(type))
    // Two restarts while the worker ran, then one while gated and one while queued: never a ladder rung.
    const seen = []
    for (const path of [['INTERRUPTED'], ['RETRY_READY', 'STARTED', 'INTERRUPTED'], ['RETRY_READY', 'STARTED', 'WORKER_FINISHED', 'INTERRUPTED'], ['RETRY_READY', 'STARTED', 'WORKER_FINISHED', 'GATES_PASSED', 'INTERRUPTED']] as const) {
      for (const type of path) machine.apply('T1', outcomeOf(type))
      seen.push(ladderOf(machine.state('T1')))
    }
    expect(seen).toEqual([
      ['RETRYING', 1, 0],
      ['RETRYING', 2, 0],
      ['RETRYING', 3, 0],
      ['RETRYING', 4, 0],
    ])
    expect(machine.state('T1')).not.toHaveProperty('failure')
    // A real failure after the restarts still takes the first rung.
    for (const type of ['RETRY_READY', 'STARTED', 'RETRY_SAME_WORKTREE'] as const) machine.apply('T1', outcomeOf(type))
    expect(ladderOf(machine.state('T1'))).toEqual(['RETRYING', 5, 1])
    // Only an attempt or its merge is interrupted: not a task waiting to start.
    const waiting = openTaskMachine(memorySink())
    for (const type of ['PLANNED', 'DEPS_MERGED'] as const) waiting.apply('T2', outcomeOf(type))
    await expectFailure(() => waiting.apply('T2', outcomeOf('INTERRUPTED')), 'INVARIANT', 'INVARIANT')
    await expectFailure(() => waiting.apply('T2', { type: 'INTERRUPTED' } as unknown as TaskOutcome), 'INVALID_EVENT', 'SYSTEMIC')
  })

  it('a malformed outcome is INVALID_EVENT and writes nothing', async () => {
    const sink = memorySink()
    const machine = openTaskMachine(sink)
    machine.apply('T1', outcomeOf('PLANNED'))
    for (const type of ['PLANNED', 'DEPS_MERGED', 'STARTED']) machine.apply('T2', outcomeOf(type as TaskOutcomeType))
    await expectFailure(() => machine.apply('T1', { type: 'DEPS_MERGE' } as unknown as TaskOutcome), 'INVALID_EVENT', 'SYSTEMIC')
    await expectFailure(() => machine.apply('T2', { type: 'RETRY_FRESH', failure: { ...FAILURE, class: 'FLAKY' } } as unknown as TaskOutcome), 'INVALID_EVENT', 'SYSTEMIC')
    await expectFailure(() => machine.apply('T2', { type: 'MERGED', commit: 'HEAD' } as TaskOutcome), 'INVALID_EVENT', 'SYSTEMIC')
    await expectFailure(() => machine.apply('bad id', outcomeOf('PLANNED')), 'INVALID_EVENT', 'SYSTEMIC')
    expect(sink.events).toHaveLength(4)
  })

  it('a failed append leaves the state as it was', () => {
    const machine = openTaskMachine({
      append(input) {
        if (input.data?.to === 'READY') throw new Error('disk full')
        return { seq: 1, at: '2026-12-17T00:00:00Z', run_id: 'run-1', v: 2, data: {}, ...input } as CswarmEvent
      },
    })
    machine.apply('T1', outcomeOf('PLANNED'))
    expect(() => machine.apply('T1', outcomeOf('DEPS_MERGED'))).toThrow()
    expect(ladderOf(machine.state('T1'))).toEqual(['QUEUED', 0, 0])
  })
})

describe('the projection replays only legal moves', () => {
  function transitionEvent(seq: number, data: Record<string, unknown>): CswarmEvent {
    return { seq, at: '2026-12-17T00:00:00Z', run_id: 'run-1', kind: TASK_TRANSITION_KIND, key: `task:T1:transition:${seq}`, data, v: 2 }
  }

  it('a tampered move in the log is INVARIANT; a record that disagrees with its move is INVALID_EVENT', async () => {
    const sink = memorySink()
    const machine = openTaskMachine(sink)
    for (const type of ['PLANNED', 'DEPS_MERGED', 'STARTED'] as const) machine.apply('T1', outcomeOf(type))
    const good = sink.events
    // RUNNING -> MERGED skips the gates and the queue.
    const skip = transitionEvent(4, { task_id: 'T1', from: 'RUNNING', to: 'MERGED', outcome: outcomeOf('MERGED'), attempt: 1, ladder_step: 0 })
    await expectFailure(() => project([...good, skip]), 'INVARIANT', 'INVARIANT')
    await expectFailure(() => openTaskMachine(memorySink(), [...good, skip]), 'INVARIANT', 'INVARIANT')
    // A move recorded from a status the task is not in.
    const stale = transitionEvent(4, { task_id: 'T1', from: 'GATED', to: 'IN_QUEUE', outcome: outcomeOf('GATES_PASSED'), attempt: 1, ladder_step: 0 })
    await expectFailure(() => project([...good, stale]), 'INVARIANT', 'INVARIANT')
    // A move legal from the task's real status (RUNNING -> CANCELLED) but recorded from another one.
    const misfiled = transitionEvent(4, { task_id: 'T1', from: 'READY', to: 'CANCELLED', outcome: outcomeOf('CANCEL'), attempt: 1, ladder_step: 0 })
    expect(project([...good, { ...misfiled, data: { ...misfiled.data, from: 'RUNNING' } }]).task_states.T1?.status).toBe('CANCELLED')
    await expectFailure(() => project([...good, misfiled]), 'INVARIANT', 'INVARIANT')
    // A legal move whose attempt was rewritten.
    const forged = transitionEvent(4, { task_id: 'T1', from: 'RUNNING', to: 'GATED', outcome: outcomeOf('WORKER_FINISHED'), attempt: 1, ladder_step: 0 })
    expect(project([...good, forged]).task_states.T1?.status).toBe('GATED')
    await expectFailure(() => project([...good, { ...forged, data: { ...forged.data, attempt: 7 } }]), 'INVALID_EVENT', 'SYSTEMIC')
  })

  it('the board log replay maps an illegal move to INVALID_BOARD', async () => {
    const root = logDir()
    const log = openEventLog(boardLogDir(root), { runId: 'run-1' })
    openTaskMachine(log).apply('T1', outcomeOf('PLANNED'))
    log.append({ kind: TASK_TRANSITION_KIND, key: 'task:T1:transition:2', data: { task_id: 'T1', from: 'QUEUED', to: 'MERGED', outcome: outcomeOf('MERGED'), attempt: 0, ladder_step: 0 } })
    log.close()
    await expectFailure(() => projectBoardLog(root), 'INVALID_BOARD', 'SYSTEMIC')
  })

  it('a state saved before task_states gets them back from any event', () => {
    const { task_states: _dropped, ...old } = project([])
    const other = { seq: 1, at: '2026-12-17T00:00:00Z', run_id: 'run-1', kind: 'DECISION', key: 'decision:D1', data: {}, v: 2 } as CswarmEvent
    expect(project([other], old as ReturnType<typeof project>).task_states).toEqual({})
  })

  it('a board write keeps the task states', () => {
    const sink = memorySink()
    openTaskMachine(sink).apply('T1', outcomeOf('PLANNED'))
    const board = { seq: 2, at: '2026-12-17T00:00:00Z', run_id: 'run-1', kind: BOARD_WRITE_KIND, key: 'board:2', data: { write: 2, part: 0, parts: 1, ops: [['set', [], { status: 'RUNNING', tasks: {} }]] }, v: 2 } as CswarmEvent
    const state = project([...sink.events, board])
    expect([state.board?.status, state.task_states.T1?.status]).toEqual(['RUNNING', 'QUEUED'])
  })

  it('property: random outcome sequences never reach an illegal state (machine and projection agree)', () => {
    let refused = 0
    const reached = new Set<string>()
    for (let seed = 1; seed <= 200; seed++) {
      const rand = prng(seed)
      const sink = memorySink()
      const machine = openTaskMachine(sink)
      const ids = ['T1', 'T2', 'T3']
      for (let step = 0; step < 60; step++) {
        const taskId = ids[Math.floor(rand() * ids.length)]!
        const before = machine.state(taskId)
        const type = randomType(rand, before?.status)
        let after: TaskState
        try {
          after = machine.apply(taskId, outcomeOf(type, step))
        } catch (error) {
          refused++
          expect((error as { code?: string }).code, `seed ${seed} step ${step}`).toBe('INVARIANT')
          expect(machine.state(taskId), `seed ${seed} step ${step}`).toEqual(before)
          continue
        }
        reached.add(after.status)
        expect(TASK_STATUSES as readonly string[]).toContain(after.status)
        if (before === undefined) expect([type, after.status, after.attempt, after.ladder_step]).toEqual(['PLANNED', 'QUEUED', 0, 0])
        else {
          expect(TASK_TABLE[before.status], `seed ${seed}: ${before.status} -> ${after.status}`).toContain(after.status)
          expect(after.attempt).toBe(before.attempt + (type === 'STARTED' ? 1 : 0))
          expect(after.ladder_step >= before.ladder_step || type === 'REQUEUED').toBe(true)
        }
        expect(after.ladder).toBe(TASK_LADDER_STEPS[after.ladder_step])
      }
      expect(sink.events.every(event => event.kind === TASK_TRANSITION_KIND)).toBe(true)
      expect(project(sink.events).task_states, `seed ${seed}`).toEqual(machine.states())
    }
    // The walk reached every status and was refused along the way too.
    expect([...reached].sort()).toEqual([...TASK_STATUSES].sort())
    expect(refused).toBeGreaterThan(100)
  })

  it('property: random raw TASK_TRANSITION events never project an illegal state', () => {
    const statuses = [...TASK_STATUSES, null]
    const reached = new Set<string>()
    for (let seed = 1; seed <= 300; seed++) {
      const rand = prng(seed)
      const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!
      let state = project([])
      for (let seq = 1; seq <= 40; seq++) {
        const before = state.task_states.T1
        const type = randomType(rand, before?.status)
        // Each field is the one a planned move would carry (by the rules written out here) or, one time in four, a random one.
        const rung = (TASK_LADDER_STEPS as readonly string[]).indexOf(type)
        const ladder = type === 'REQUEUED' ? 0 : rung > 0 ? rung : (before?.ladder_step ?? 0)
        const event = transitionEvent(seq, {
          task_id: 'T1',
          from: rand() < 0.75 ? (before?.status ?? null) : pick(statuses),
          to: rand() < 0.75 ? TARGET[type] : pick(TASK_STATUSES),
          outcome: outcomeOf(type, seq),
          attempt: rand() < 0.75 ? (before?.attempt ?? 0) + (type === 'STARTED' ? 1 : 0) : Math.floor(rand() * 3),
          ladder_step: rand() < 0.75 ? ladder : Math.floor(rand() * 5),
        })
        try {
          state = project([event], state)
        } catch (error) {
          // A refused event is a refusal (INVARIANT or INVALID_EVENT), never some other crash.
          const code = (error as { code?: unknown }).code
          if (code !== 'INVARIANT' && code !== 'INVALID_EVENT') throw error
          continue
        }
        const after = state.task_states.T1!
        reached.add(after.status)
        if (before === undefined) expect(after.status).toBe('QUEUED')
        else {
          expect(TASK_TABLE[before.status], `seed ${seed} seq ${seq}`).toContain(after.status)
          expect(after.ladder_step >= before.ladder_step || type === 'REQUEUED').toBe(true)
        }
      }
    }
    expect([...reached].sort()).toEqual([...TASK_STATUSES].sort())
  })
})
