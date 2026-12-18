// #32 (E10.9, design §3.8, D4, audit planning M5): the plan-time verify probe is deterministic. A red
// dry run is repeated up to three times and classified as stable-red, flaky or timeout: only a stable
// red refuses, a flaky base test is an advisory and quarantined from red-on-base, and a timeout is
// INCONCLUSIVE (never a pass, never cached). Fixtures are scripted (a counter file outside the tree
// decides each run), hangs use a short injected deadline. No model, no network.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ErrorClass } from '../shared/errors'
import { runGates } from '../supervisor/gates/pipeline'
import type { PipelineResult } from '../supervisor/gates/pipeline'
import { redCheckFailure as engineRedCheckFailure, redOnBaseGate } from '../supervisor/gates/red-on-base'
import { runRedOnBaseCheck } from '../supervisor/mutation-gate'
import { engineRedCheckOptions } from '../supervisor/swarm-engine'
import type { RedOnBaseFacts } from '../supervisor/gates/red-on-base'
import { PLAN_VERIFY_CMD_PREEXISTING_RED, VERIFY_PROBE_FLAKY, VERIFY_PROBE_INCONCLUSIVE, VERIFY_PROBE_MAX_RUNS, probeVerifyCommands, probedDurationMs } from '../supervisor/verify-probe'
import type { VerifyProbeAdvisory, VerifyProbeCache } from '../supervisor/verify-probe'
import { cleanupTemp, forbidNetwork, tempDir, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

const SLOW = 60_000
const CORPUS = 'Add mul() to the calculator'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

/** `bin/probe <counter> <red runs, space separated> [hang|vary]`: counts its runs in a file outside the tree; `vary` names another test each run. */
const PROBE_SCRIPT = [
  '#!/bin/sh',
  'n=$(cat "$1" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$1"',
  'if [ "$3" = hang ]; then exec sleep 30; fi',
  'for red in $2; do',
  '  if [ "$red" = "$n" ] && [ "$3" = vary ]; then echo " FAIL  test/base$n.test.js"; exit 1; fi',
  '  if [ "$red" = "$n" ]; then echo " FAIL  test/base.test.js"; echo "AssertionError: expected 3 to be 4"; exit 1; fi',
  'done',
  'exit 0',
  '',
].join('\n')

function probeRepo(): TempRepo {
  const repo = tempRepo()
  repo.write('bin/probe', PROBE_SCRIPT)
  repo.write('src/calc.js', 'export const add = (a, b) => a + b\n')
  repo.commit('base')
  return repo
}

type Probe = { issues: Awaited<ReturnType<typeof probeVerifyCommands>>; advisories: VerifyProbeAdvisory[]; quarantine: Set<string>; cache: VerifyProbeCache; runs: () => number; cmd: string; root: string }

async function probe(reds: string, options: { hang?: boolean; vary?: boolean; cache?: VerifyProbeCache; counter?: string; repo?: TempRepo } = {}): Promise<Probe> {
  const repo = options.repo ?? probeRepo()
  const counter = options.counter ?? join(tempDir(), 'runs')
  const cmd = `sh bin/probe '${counter}' '${reds}'${options.hang === true ? ' hang' : options.vary === true ? ' vary' : ''}`
  const advisories: VerifyProbeAdvisory[] = []
  const quarantine = new Set<string>()
  const cache = options.cache ?? new Map()
  const issues = await probeVerifyCommands([{ task_id: 'T1', verify_cmd: cmd, contract: 'c', edit_targets: ['src/calc.js'] }], {
    cwd: repo.root,
    cache,
    logDir: tempDir(),
    missionCorpus: CORPUS,
    quarantine,
    onAdvisory: advisory => advisories.push(advisory),
    ...(options.hang === true ? { timeoutMs: 2_000 } : {}),
  })
  const runs = (): number => {
    try {
      return Number(readFileSync(counter, 'utf8').trim())
    } catch {
      return 0
    }
  }
  return { issues, advisories, quarantine, cache, runs, cmd, root: repo.root }
}

describe('E10.9 · the verify probe classifies stable red, flaky and timeout', () => {
  it('stable red: red in all three runs refuses with PREEXISTING_RED, quarantines nothing', { timeout: SLOW }, async () => {
    const run = await probe('1 2 3')
    expect(run.runs()).toBe(VERIFY_PROBE_MAX_RUNS)
    expect(run.issues.map(issue => [issue.code, issue.task_id])).toEqual([[PLAN_VERIFY_CMD_PREEXISTING_RED, 'T1']])
    expect(run.advisories).toEqual([])
    expect([...run.quarantine]).toEqual([])
    expect(run.cache.get(`${run.root}\0${run.cmd}`)).toMatchObject({ outcome: 'stable-red', verdict: 'failing', runs: 3, failing: ['test/base.test.js'] })
  })

  it('flaky (fails 1 of 3): never blocks planning, is an advisory and quarantines the test from red-on-base', { timeout: SLOW }, async () => {
    const run = await probe('1')
    expect(run.issues).toEqual([])
    expect(run.runs()).toBe(2)
    expect(run.advisories.map(advisory => [advisory.code, advisory.task_id, advisory.tests])).toEqual([[VERIFY_PROBE_FLAKY, 'T1', ['test/base.test.js']]])
    expect([...run.quarantine]).toEqual(['test/base.test.js'])
    expect(run.cache.get(`${run.root}\0${run.cmd}`)).toMatchObject({ outcome: 'flaky', verdict: 'inconclusive' })
    // A flaky probe is no green baseline either.
    expect(probedDurationMs(run.cache, run.root, run.cmd)).toBeUndefined()
  })

  it('red in every run but on a different test each time is flaky, not a stable red', { timeout: SLOW }, async () => {
    const run = await probe('1 2 3', { vary: true })
    expect(run.runs()).toBe(VERIFY_PROBE_MAX_RUNS)
    expect(run.issues).toEqual([])
    expect(run.advisories.map(advisory => advisory.code)).toEqual([VERIFY_PROBE_FLAKY])
    expect([...run.quarantine].sort()).toEqual(['test/base1.test.js', 'test/base2.test.js', 'test/base3.test.js'])
  })

  it('hang: a timeout is INCONCLUSIVE, never a pass; it is cached, so a replan neither re-runs it nor repeats the advisory', { timeout: SLOW }, async () => {
    const repo = probeRepo()
    const counter = join(tempDir(), 'runs')
    const cache: VerifyProbeCache = new Map()
    const first = await probe('', { hang: true, cache, counter, repo })
    expect(first.issues).toEqual([])
    expect(first.runs()).toBe(1)
    expect(first.advisories.map(advisory => [advisory.code, advisory.task_id])).toEqual([[VERIFY_PROBE_INCONCLUSIVE, 'T1']])
    expect(cache.get(`${repo.root}\0${first.cmd}`)).toMatchObject({ outcome: 'timeout', verdict: 'inconclusive' })
    expect(probedDurationMs(cache, repo.root, first.cmd)).toBeUndefined()
    const second = await probe('', { hang: true, cache, counter, repo })
    expect(second.runs()).toBe(1)
    expect(second.issues).toEqual([])
    expect(second.advisories).toEqual([])
  })
})

describe('E10.9 · red-on-base never counts a red that only a quarantined flaky test explains', () => {
  const BUG_SRC = 'export const cap = n => n\n'
  const FIXED_SRC = 'export const cap = n => Math.min(n, 10)\n'
  const RED_TEST = "import { cap } from '../src/cap.mjs'\nif (cap(11) !== 10) throw new Error('cap')\n"
  const GREEN_TEST = "import { cap } from '../src/cap.mjs'\nif (cap(3) !== 3) throw new Error('cap')\n"
  // The suite: the task's test, then the base's flaky test, here on a red run.
  const SUITE = ['#!/bin/sh', 'st=0', 'node test/cap.test.mjs >/dev/null 2>&1 || { echo " FAIL  test/cap.test.mjs"; st=1; }', 'echo " FAIL  test/flaky.test.js"', 'exit 1', ''].join('\n')
  // The task's test alone: red only when it fails.
  const OWN_SUITE = ['#!/bin/sh', 'node test/cap.test.mjs >/dev/null 2>&1 || { echo " FAIL  test/cap.test.mjs"; exit 1; }', 'exit 0', ''].join('\n')

  function facts(test: string, quarantined?: ReadonlySet<string>, suite = SUITE): RedOnBaseFacts {
    const repo = tempRepo()
    repo.write('.gitignore', '.swarm/\n')
    repo.write('src/cap.mjs', BUG_SRC)
    repo.write('bin/suite', suite)
    const base = repo.commit('base')
    repo.write('src/cap.mjs', FIXED_SRC)
    repo.write('test/cap.test.mjs', test)
    return {
      mode: 'bugfix',
      repoRoot: repo.root,
      workerId: 'w1-T7',
      base,
      worktree: repo.root,
      editTargets: ['src/cap.mjs', 'test/cap.test.mjs'],
      verifyCmd: 'sh bin/suite',
      logPath: join(tempDir(), 'red.log'),
      ...(quarantined === undefined ? {} : { quarantined }),
    }
  }
  const run = (f: RedOnBaseFacts): Promise<PipelineResult> => runGates([redOnBaseGate()], { task: { task_id: 'T7' }, facts: f, journal: { record: () => undefined }, keyPrefix: 'task:T7:attempt:1' })
  const verdictOf = (result: PipelineResult): unknown => (result.ok ? result.ran.map(item => item.outcome) : { code: result.digest.code, class: result.digest.class })

  it('a test green on base whose run is red only on the quarantined flaky test is INCONCLUSIVE, not a proof', { timeout: SLOW }, async () => {
    const quarantined = new Set(['test/flaky.test.js'])
    expect(verdictOf(await run(facts(GREEN_TEST, quarantined)))).toEqual({ code: 'BUGFIX_RED_CHECK_INCONCLUSIVE', class: ErrorClass.TASK_FAULT })
    // The overlaid test's own red still proves the fix, quarantine or not.
    expect(verdictOf(await run(facts(RED_TEST, quarantined)))).toEqual(['pass'])
  })

  it('a quarantined id that is the task\'s own overlaid test never excuses its red: the red still proves the fix', { timeout: SLOW }, async () => {
    expect(verdictOf(await run(facts(RED_TEST, new Set(['test/cap.test.mjs']), OWN_SUITE)))).toEqual(['pass'])
  })

  it('the engine runs red-on-base with the mission quarantine: a quarantined-only red is its BUGFIX_RED_CHECK_INCONCLUSIVE', { timeout: SLOW }, async () => {
    const quarantine = new Set(['test/flaky.test.js'])
    const engineRun = async (test: string): Promise<ReturnType<typeof engineRedCheckFailure>> => {
      const f = facts(test)
      const red = await runRedOnBaseCheck(engineRedCheckOptions({ repoRoot: f.repoRoot, workerId: f.workerId, base: f.base, worktree: f.worktree, testFiles: ['test/cap.test.mjs'], verifyCmd: f.verifyCmd, logPath: f.logPath, quarantine }))
      return engineRedCheckFailure(red, { verifyCmd: f.verifyCmd, onBase: 'the staging base', tests: ['test/cap.test.mjs'], logRel: 'red.log' })
    }
    expect((await engineRun(GREEN_TEST))?.code).toBe('BUGFIX_RED_CHECK_INCONCLUSIVE')
    expect(await engineRun(RED_TEST)).toBeUndefined()
  })
})
