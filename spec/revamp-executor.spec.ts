// v0.2 E4.3 (#41) · the task executor: worker attempt -> gate pipeline -> IN_QUEUE (design §3.8, F15).
// A scripted worker edits a real worktree (real git, the engine's worktree-manager); the gates are fakes
// that read what the worker left and pass, fail or waive.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import type { CswarmEvent } from '../shared/events'
import type { TaskFailure, TaskState } from '../shared/status'
import { gateDigestOf, ladderOutcome, runExecutor, taskResultOf } from '../supervisor/exec/executor'
import type { ExecutorOutcome } from '../supervisor/exec/executor'
import { openTaskMachine } from '../supervisor/exec/task-machine'
import type { TaskMachine } from '../supervisor/exec/task-machine'
import { fail, pass, waive } from '../supervisor/gates/gate'
import type { Gate, GateResult } from '../supervisor/gates/gate'
import type { GateEvent } from '../supervisor/gates/pipeline'
import type { WorkerAttemptWorktree } from '../supervisor/exec/worker'
import type { ActivityClock, ActivityContext } from '../supervisor/runtime/activity'
import { initStagingWorktree, listWorkerBranchIds, listWorkerWorktreeIds, stagingBranchName, workerBranchName } from '../supervisor/worktree-manager'
import { repoWith, writeText } from './engine-fixtures'
import { cleanupTemp, expectFailure } from './helpers'

afterEach(() => cleanupTemp())

// Real git: latency under load is unbounded; no assertion is on time.
vi.setConfig({ testTimeout: 120_000 })

const MISSION = 'executor-mission'
type Repo = ReturnType<typeof repoWith>
type Task = { task_id: string }
/** What the fake gates judge: the edited file as the worker left it, and the worker's own report. */
type Facts = { text: string; report: string }

async function stagedRepo(): Promise<Repo> {
  const repo = repoWith({ 'src/a.js': 'export const a = 1\n' })
  await initStagingWorktree(repo.root, MISSION, repo.git('rev-parse', 'HEAD'))
  return repo
}

function gate(id: string, judge: (facts: Facts) => GateResult, runs?: string[]): Gate<Task, Facts> {
  return {
    id,
    applies: () => true,
    run: ({ facts }) => {
      runs?.push(id)
      return judge(facts)
    },
  }
}

/** A stub gate: fails when the worker left a TODO in src/a.js. */
const stubGate = (runs?: string[]): Gate<Task, Facts> => gate('stub', facts => (facts.text.includes('TODO') ? fail('UNFINISHED_STUB_MARKER', 'TODO left in src/a.js', ['src/a.js']) : pass()), runs)

type ExecutorOpts = { text: string; gates: Gate<Task, Facts>[]; ladderStep?: number; attempt?: number; events?: GateEvent[]; work?: (worktree: WorkerAttemptWorktree, ctx: ActivityContext) => Promise<string>; clock?: ActivityClock; timeoutMs?: number; signal?: AbortSignal }

function executor(repo: Repo, opts: ExecutorOpts): Promise<ExecutorOutcome<string>> {
  const attempt = opts.attempt ?? 1
  return runExecutor<string, Task, Facts>({
    repoRoot: repo.root,
    missionId: MISSION,
    task: { task_id: 'T1' },
    attempt,
    ladderStep: opts.ladderStep ?? 0,
    editTargets: ['src/a.js'],
    work:
      opts.work ??
      (async worktree => {
        writeText(join(worktree.worktreePath, 'src/a.js'), opts.text)
        return `edited by ${worktree.workerId}`
      }),
    facts: (worktree, report) => ({ text: readFileSync(join(worktree.worktreePath, 'src/a.js'), 'utf8'), report }),
    gates: opts.gates,
    gateJournal: { record: event => void opts.events?.push(event) },
    ...(opts.clock === undefined ? {} : { clock: opts.clock }),
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  })
}

/** A clock whose sleeps (the attempt's deadline) end only when `fire` is called. */
function manualClock(): ActivityClock & { fire(): void } {
  const sleeping: (() => void)[] = []
  return {
    now: () => 0,
    sleep: (_ms, signal) =>
      new Promise<void>((resolve, reject) => {
        sleeping.push(resolve)
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
    fire: () => {
      for (const wake of sleeping.splice(0)) wake()
    },
  }
}

/** Lets every pending promise chain settle (a macrotask boundary), with no wall-clock wait. */
const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

/** A task machine at RUNNING (attempt 1, the given ladder step), over an in-memory sink. */
function runningMachine(ladderStep = 0): TaskMachine {
  const events: CswarmEvent[] = []
  const machine = openTaskMachine({ append: input => (events.push({ seq: events.length + 1, at: '2026-12-19T00:00:00Z', run_id: 'r', v: 2, data: {}, ...input } as CswarmEvent), events.at(-1) as CswarmEvent) })
  machine.apply('T1', { type: 'PLANNED' })
  machine.apply('T1', { type: 'DEPS_MERGED' })
  machine.apply('T1', { type: 'STARTED', worker_id: 'T1.a1' })
  const failure: TaskFailure = { class: ErrorClass.TASK_FAULT, code: 'VERIFY_FAILED', digest: 'exit 1' }
  const rungs = (['RETRY_SAME_WORKTREE', 'RETRY_FRESH'] as const).slice(0, ladderStep)
  for (const rung of rungs) {
    machine.apply('T1', { type: 'WORKER_FINISHED' })
    machine.apply('T1', { type: rung, failure })
    machine.apply('T1', { type: 'RETRY_READY' })
    machine.apply('T1', { type: 'STARTED', worker_id: `T1.a${(machine.state('T1') as TaskState).attempt + 1}` })
  }
  return machine
}

const leftovers = (repo: Repo): string[] => [...listWorkerWorktreeIds(repo.root).map(id => `wt:${id}`), ...listWorkerBranchIds(repo.root, MISSION).map(id => `branch:${id}`)]

describe('#41 a gated run ends IN_QUEUE with its branch handed to the queue, never merged', () => {
  it('pass: the gates judge the worker\'s worktree, the branch is kept and the outcomes reach IN_QUEUE', async () => {
    const repo = await stagedRepo()
    const stagingHead = repo.git('rev-parse', stagingBranchName(MISSION))
    const events: GateEvent[] = []
    const ended = await executor(repo, { text: 'export const a = 2\n', gates: [stubGate(), gate('report', facts => (facts.report === 'edited by T1.a1' ? pass() : fail('WORKER_ERROR', facts.report)))], events })
    expect(ended.kind).toBe('IN_QUEUE')
    const queued = ended as Extract<ExecutorOutcome<string>, { kind: 'IN_QUEUE' }>
    expect(queued.queue).toMatchObject({ task_id: 'T1', attempt: 1, worker_id: 'T1.a1', branch: workerBranchName(MISSION, 'T1.a1') })
    // The gated worktree is the queue's: still there, with the worker's edit.
    expect(readFileSync(join(queued.queue.worktree_path, 'src/a.js'), 'utf8')).toBe('export const a = 2\n')
    expect(leftovers(repo)).toEqual(['wt:T1.a1', 'branch:T1.a1'])
    // No merge: the staging branch has not moved.
    expect(repo.git('rev-parse', stagingBranchName(MISSION))).toBe(stagingHead)
    expect(events.map(event => [event.key, event.data.outcome])).toEqual([
      ['task:T1:attempt:1:gate:stub', 'pass'],
      ['task:T1:attempt:1:gate:report', 'pass'],
    ])
    const machine = runningMachine()
    for (const outcome of taskResultOf(ended).outcomes) machine.apply('T1', outcome)
    expect(machine.state('T1')?.status).toBe('IN_QUEUE')
  })

  it('waive: a waived gate still reaches IN_QUEUE, its reason kept in the result', async () => {
    const repo = await stagedRepo()
    const ended = await executor(repo, { text: 'export const a = 3\n', gates: [gate('vacuous', () => waive('wiring task: no test can fail first')), stubGate()] })
    expect(ended.kind).toBe('IN_QUEUE')
    expect(ended.kind === 'IN_QUEUE' ? ended.gates.waived.map(w => w.gate) : []).toEqual(['vacuous'])
    expect(taskResultOf(ended).outcomes.map(outcome => outcome.type)).toEqual(['WORKER_FINISHED', 'GATES_PASSED'])
  })
})

describe('#41 a gate Fail is a structured digest the retry ladder consumes', () => {
  it('fail: the first failure retries with the digest; later gates never run and the worktree goes', async () => {
    const repo = await stagedRepo()
    const runs: string[] = []
    const ended = await executor(repo, { text: 'export const a = 1 // TODO\n', gates: [stubGate(runs), gate('after', () => pass(), runs)] })
    expect(ended.kind).toBe('GATE_FAILED')
    const failed = ended as Extract<ExecutorOutcome<string>, { kind: 'GATE_FAILED' }>
    expect(runs).toEqual(['stub'])
    expect(failed.gates.not_run).toEqual(['after'])
    expect(failed.outcomes.map(outcome => outcome.type)).toEqual(['WORKER_FINISHED', 'RETRY_SAME_WORKTREE'])
    expect(failed.failure).toMatchObject({ class: ErrorClass.TASK_FAULT, code: 'UNFINISHED_STUB_MARKER' })
    // The rung's digest reads back as the pipeline's bounded GateDigest: gate, code, files.
    expect(gateDigestOf(failed.failure)).toEqual({ gate: 'stub', class: ErrorClass.TASK_FAULT, code: 'UNFINISHED_STUB_MARKER', files: ['src/a.js'], files_omitted: 0, detail: 'TODO left in src/a.js' })
    expect(leftovers(repo)).toEqual([])
    expect(existsSync(failed.cleanup?.partialDiff?.diffPath as string)).toBe(true)

    const machine = runningMachine()
    for (const outcome of taskResultOf(ended).outcomes) machine.apply('T1', outcome)
    const state = machine.state('T1') as TaskState
    expect([state.status, state.ladder, state.failure?.code]).toEqual(['RETRYING', 'RETRY_SAME_WORKTREE', 'UNFINISHED_STUB_MARKER'])
    expect(gateDigestOf(state.failure as TaskFailure)?.files).toEqual(['src/a.js'])
  })

  it('the rung climbs from the task\'s ladder step: retry fresh, then quarantine', async () => {
    const repo = await stagedRepo()
    const second = await executor(repo, { text: 'TODO\n', gates: [stubGate()], ladderStep: 1, attempt: 2 })
    const third = await executor(repo, { text: 'TODO\n', gates: [stubGate()], ladderStep: 2, attempt: 3 })
    expect([second, third].map(ended => (ended.kind === 'GATE_FAILED' ? ended.outcomes.at(-1)?.type : ended.kind))).toEqual(['RETRY_FRESH', 'QUARANTINE'])
    for (const [step, ended, status] of [[1, second, 'RETRYING'], [2, third, 'QUARANTINED']] as const) {
      const machine = runningMachine(step)
      for (const outcome of taskResultOf(ended).outcomes) machine.apply('T1', outcome)
      expect(machine.state('T1')?.status).toBe(status)
    }
  })

  it('a TRANSIENT gate Fail climbs the ladder like a TASK_FAULT', () => {
    const failure: TaskFailure = { class: ErrorClass.TRANSIENT, code: 'GIT_FAILED', digest: '{}' }
    expect([0, 1, 2].map(step => ladderOutcome(failure, step)?.type)).toEqual(['RETRY_SAME_WORKTREE', 'RETRY_FRESH', 'QUARANTINE'])
  })

  it('a USAGE_WINDOW gate Fail is escalated and thrown with its class', async () => {
    const repo = await stagedRepo()
    const ended = await executor(repo, { text: 'export const a = 5\n', gates: [gate('models', () => fail('RATE_LIMITED', 'usage window', [], ErrorClass.USAGE_WINDOW))] })
    expect(ended.kind).toBe('GATE_ESCALATED')
    await expectFailure(() => taskResultOf(ended), 'RATE_LIMITED', ErrorClass.USAGE_WINDOW)
  })

  it('a PREREQUISITE or SYSTEMIC gate Fail asks the person', () => {
    for (const klass of [ErrorClass.PREREQUISITE, ErrorClass.SYSTEMIC]) {
      expect(ladderOutcome({ class: klass, code: 'PROOF_CHECKOUT_DIVERGED', digest: '{}' }, 0)?.type).toBe('ASK_USER')
    }
  })

  it('an INVARIANT gate Fail is escalated: no outcome, and the reconciler gets it thrown with its class', async () => {
    const repo = await stagedRepo()
    const ended = await executor(repo, { text: 'export const a = 4\n', gates: [gate('slices', () => fail('RECEIPT_EDIT_SLICES_TAMPERED', 'slices changed', [], ErrorClass.INVARIANT))] })
    expect(ended.kind).toBe('GATE_ESCALATED')
    expect(leftovers(repo)).toEqual([])
    await expectFailure(() => taskResultOf(ended), 'RECEIPT_EDIT_SLICES_TAMPERED', ErrorClass.INVARIANT)
  })
})

describe('#41 an attempt that does not finish has a typed outcome too', () => {
  it('a worker that throws ends ATTEMPT_FAILED with its code; no gate runs and nothing is left', async () => {
    const repo = await stagedRepo()
    const runs: string[] = []
    const ended = await executor(repo, {
      text: '',
      gates: [stubGate(runs)],
      work: async () => {
        throw Object.assign(new Error('worker fell over'), { code: 'WORKER_ERROR' })
      },
    })
    expect(ended).toMatchObject({ kind: 'ATTEMPT_FAILED', failure: { class: ErrorClass.TASK_FAULT, code: 'WORKER_ERROR' } })
    expect(runs).toEqual([])
    expect(leftovers(repo)).toEqual([])
    await expectFailure(() => taskResultOf(ended), 'WORKER_ERROR', ErrorClass.TASK_FAULT)
  })

  it('a gate result that cannot be recorded fails the attempt instead of handing an unrecorded branch on', async () => {
    const repo = await stagedRepo()
    const ended = await runExecutor<string, Task, Facts>({
      repoRoot: repo.root,
      missionId: MISSION,
      task: { task_id: 'T1' },
      attempt: 1,
      ladderStep: 0,
      work: async () => 'done',
      facts: () => ({ text: '', report: 'done' }),
      gates: [stubGate()],
      gateJournal: {
        record: () => {
          throw Object.assign(new Error('log closed'), { code: 'EVENT_LOG_CLOSED' })
        },
      },
    })
    expect(ended).toMatchObject({ kind: 'ATTEMPT_FAILED', failure: { code: 'EVENT_LOG_CLOSED' } })
    expect(leftovers(repo)).toEqual([])
  })
})

describe('#41 review: a stopped attempt runs and records no more gates', () => {
  it('the deadline fires while a gate runs: ATTEMPT_FAILED, and no GATE_RESULT or gate after it', async () => {
    const repo = await stagedRepo()
    const clock = manualClock()
    const events: GateEvent[] = []
    const runs: string[] = []
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    let entered!: () => void
    const inside = new Promise<void>(resolve => (entered = resolve))
    const slow: Gate<Task, Facts> = {
      id: 'slow',
      applies: () => true,
      run: async () => {
        runs.push('slow')
        entered()
        await held
        return pass()
      },
    }
    const ending = executor(repo, { text: 'export const a = 6\n', gates: [gate('first', () => pass(), runs), slow, gate('after', () => pass(), runs)], events, clock, timeoutMs: 1_000 })
    await inside
    clock.fire()
    const ended = await ending
    expect(ended).toMatchObject({ kind: 'ATTEMPT_FAILED', failure: { code: 'ACTIVITY_TIMEOUT' } })
    // The slow gate finishes after the attempt ended: its result is not recorded, and no gate follows.
    release()
    await settle()
    expect(events.map(event => event.data.gate)).toEqual(['first'])
    expect(runs).toEqual(['first', 'slow'])
    expect(leftovers(repo)).toEqual([])
  })

  it('a cancelled attempt ends ATTEMPT_FAILED ABORTED, before any gate runs', async () => {
    const repo = await stagedRepo()
    const controller = new AbortController()
    const runs: string[] = []
    const events: GateEvent[] = []
    const ended = await executor(repo, {
      text: '',
      gates: [stubGate(runs)],
      events,
      signal: controller.signal,
      work: (_worktree, ctx) => {
        controller.abort()
        return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }))
      },
    })
    expect(ended).toMatchObject({ kind: 'ATTEMPT_FAILED', failure: { code: 'ABORTED' } })
    expect([runs, events]).toEqual([[], []])
    await expectFailure(() => taskResultOf(ended), 'ABORTED', ErrorClass.TRANSIENT)
  })

  it('a malformed gate list is refused before the worker starts', async () => {
    const repo = await stagedRepo()
    let worked = 0
    const twice = [stubGate(), stubGate()]
    await expectFailure(
      executor(repo, {
        text: '',
        gates: twice,
        work: async () => {
          worked += 1
          return 'done'
        },
      }),
      'INVALID_GATE_PIPELINE',
      ErrorClass.SYSTEMIC,
    )
    expect(worked).toBe(0)
    expect(leftovers(repo)).toEqual([])
  })
})
