// #27 (E10.4, audit engine M5): red-on-base, micro-mutation and base replay as gates on the E10.2
// interface. No proof gate writes a worker, queue or staging worktree: mutants run in a throwaway
// `_redcheck-*` checkout made by the git activity, and every verify runs there. No model, no network.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ErrorClass } from '../shared/errors'
import { baseReplayGate } from '../supervisor/gates/base-replay'
import type { BaseReplayFacts } from '../supervisor/gates/base-replay'
import type { Gate, GateTask } from '../supervisor/gates/gate'
import { mutantsGate } from '../supervisor/gates/mutants'
import type { MutantsFacts } from '../supervisor/gates/mutants'
import { runGates } from '../supervisor/gates/pipeline'
import type { GateEvent, PipelineResult } from '../supervisor/gates/pipeline'
import { redOnBaseGate } from '../supervisor/gates/red-on-base'
import type { RedOnBaseFacts } from '../supervisor/gates/red-on-base'
import { findMutationSites, runMicroMutation, withProofCheckout } from '../supervisor/mutation-gate'
import type { MutationReport } from '../supervisor/mutation-gate'
import { initStagingWorktree } from '../supervisor/worktree-manager'
import { cleanupTemp, forbidNetwork, tempDir, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

const SLOW = 60_000
const TASK: GateTask = { task_id: 'T7' }

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const BASE_SRC = 'export const f = (a, b) => a === b\n'
const NEW_SRC = 'export const f = (a, b) => a === b && a >= 1\n'
const NEW_TEST = [
  "import { f } from '../src/a.mjs'",
  "if (f(1, 1) !== true) throw new Error('f(1, 1)')",
  "if (f(1, 2) !== false) throw new Error('f(1, 2)')",
  "if (f(0, 0) !== false) throw new Error('f(0, 0)')",
  '',
].join('\n')

/** Every verify appends its cwd to `cwds`, so a test sees where each run happened. */
const stamped = (cwds: string, cmd: string): string => `pwd >> '${cwds}' && ${cmd}`

/** What a worktree holds: its git status plus the bytes of every changed and untracked file. */
function treeState(root: string, git: (...args: string[]) => string): string {
  // .swarm/ holds cswarm's own state (logs, throwaway checkouts): not the tree under proof.
  const status = git('-C', root, 'status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching')
    .split('\n')
    .filter(line => !line.slice(3).startsWith('.swarm/'))
    .join('\n')
  const files = git('-C', root, 'ls-files', '--cached', '--others', '--exclude-standard').split('\n').filter(Boolean).sort()
  return [status, ...files.map(file => `${file}\0${readFileSync(join(root, file), 'utf8')}`)].join('\n')
}

const redcheckDirs = (root: string): string[] => (existsSync(join(root, '.swarm', 'wt')) ? readdirSync(join(root, '.swarm', 'wt')).filter(name => name.startsWith('_redcheck-')) : [])

const cwdsOf = (path: string): string[] => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [])

function journal(): { events: GateEvent[]; record: (event: GateEvent) => void } {
  const events: GateEvent[] = []
  return { events, record: event => events.push(event) }
}

function runOne<F>(gate: Gate<GateTask, F>, facts: F): Promise<PipelineResult> {
  return runGates([gate], { task: TASK, facts, journal: journal(), keyPrefix: 'task:T7:attempt:1' })
}

/** The failing gate's code and class, or the outcome of every gate that ran. */
const verdictOf = (result: PipelineResult): unknown => (result.ok ? result.ran.map(run => run.outcome) : { code: result.digest.code, class: result.digest.class })

/** A repo whose staging worktree holds the merged change (src/a.mjs and its new test) as a commit. */
async function stagingFixture(): Promise<{ repo: TempRepo; staging: string; git: (...args: string[]) => string }> {
  const repo = tempRepo()
  repo.write('.gitignore', 'local.cfg\n')
  repo.write('src/a.mjs', BASE_SRC)
  const base = repo.commit('base')
  const { worktreePath: staging } = await initStagingWorktree(repo.root, 'proof-gates', base)
  writeFileSync(join(staging, 'src/a.mjs'), NEW_SRC)
  mkdirSync(join(staging, 'test'))
  writeFileSync(join(staging, 'test/a.test.mjs'), NEW_TEST)
  repo.git('-C', staging, 'add', '-A')
  repo.git('-C', staging, 'commit', '-q', '-m', 'merge T7')
  // An ignored local file, as a developer's checkout has: read by the verify of one test below.
  writeFileSync(join(staging, 'local.cfg'), 'x\n')
  return { repo, staging, git: (...args: string[]) => repo.git(...args) }
}

function mutantsFacts(staging: string, repoRoot: string, verifyCmd: string, onReport?: (report: MutationReport) => void): MutantsFacts {
  const sites = findMutationSites([{ file: 'src/a.mjs', line: 1, text: NEW_SRC.trimEnd() }])
  const logs = tempDir()
  return {
    mode: 'feature',
    repoRoot,
    checkoutId: 'w1-T7-mt',
    worktree: staging,
    sites,
    verifyCmd,
    baselineMs: 200,
    logPathOf: n => join(logs, `m${n}.log`),
    maxMutants: 8,
    restoreTargets: ['src/a.mjs', 'test/a.test.mjs'],
    ...(onReport === undefined ? {} : { onReport }),
  }
}

describe('the mutants gate never writes the staging worktree (M5)', () => {
  it('kills every mutant in a throwaway checkout: the staging tree is untouched and no verify ran in it', { timeout: SLOW }, async () => {
    const { repo, staging, git } = await stagingFixture()
    const before = treeState(staging, git)
    const cwds = join(tempDir(), 'cwds.log')
    let report: MutationReport | undefined
    const result = await runOne(mutantsGate(), mutantsFacts(staging, repo.root, stamped(cwds, 'node test/a.test.mjs'), r => (report = r)))

    expect(verdictOf(result)).toEqual(['pass'])
    expect([report?.tested, report?.killed]).toEqual([3, 3])
    expect(treeState(staging, git)).toBe(before)
    // The control and the 3 mutants each ran once, all inside a removed throwaway checkout.
    const ran = cwdsOf(cwds)
    expect(ran.length).toBe(4)
    expect(ran.filter(cwd => cwd.startsWith(join(repo.root, '.swarm', 'wt', '_redcheck-w1-T7-mt-')))).toEqual(ran)
    expect(redcheckDirs(repo.root)).toEqual([])
  })

  it('weak tests still fail WEAK_TESTS_SURVIVED_ALL_MUTANTS, and a verify that writes files writes only the checkout', { timeout: SLOW }, async () => {
    const { repo, staging, git } = await stagingFixture()
    const before = treeState(staging, git)
    const cwds = join(tempDir(), 'cwds.log')
    const result = await runOne(mutantsGate(), mutantsFacts(staging, repo.root, stamped(cwds, 'echo ran >> src/a.mjs.log && echo gen > test/a.test.mjs')))

    expect(verdictOf(result)).toEqual({ code: 'WEAK_TESTS_SURVIVED_ALL_MUTANTS', class: ErrorClass.TASK_FAULT })
    expect(treeState(staging, git)).toBe(before)
    expect(existsSync(join(staging, 'src/a.mjs.log'))).toBe(false)
    expect(cwdsOf(cwds).some(cwd => cwd === staging)).toBe(false)
    expect(redcheckDirs(repo.root)).toEqual([])
  })

  it('a checkout whose unmutated verify fails is refused PROOF_CHECKOUT_DIVERGED, never counted as kills', { timeout: SLOW }, async () => {
    const { repo, staging, git } = await stagingFixture()
    const before = treeState(staging, git)
    // local.cfg is ignored, so the checkout lacks it: verify fails there with no mutant applied.
    const result = await runOne(mutantsGate(), mutantsFacts(staging, repo.root, 'test -f local.cfg && node test/a.test.mjs'))

    expect(verdictOf(result)).toEqual({ code: 'PROOF_CHECKOUT_DIVERGED', class: ErrorClass.SYSTEMIC })
    expect(treeState(staging, git)).toBe(before)
    expect(redcheckDirs(repo.root)).toEqual([])
  })

  it('runMicroMutation with `checkout` copies uncommitted worktree bytes in and leaves the worktree untouched', { timeout: SLOW }, async () => {
    const repo = tempRepo()
    repo.write('.gitignore', '.swarm/\n')
    repo.write('src/a.mjs', BASE_SRC)
    repo.commit('base')
    // The change under proof is uncommitted, as in a worker's worktree.
    repo.write('src/a.mjs', NEW_SRC)
    repo.write('test/a.test.mjs', NEW_TEST)
    const before = treeState(repo.root, repo.git)
    const cwds = join(tempDir(), 'cwds.log')
    const logs = tempDir()
    const report = await runMicroMutation({
      repoRoot: repo.root,
      worktree: repo.root,
      sites: findMutationSites([{ file: 'src/a.mjs', line: 1, text: NEW_SRC.trimEnd() }]),
      verifyCmd: stamped(cwds, 'node test/a.test.mjs && echo ok >> verify.out'),
      baselineMs: 200,
      logPathOf: n => join(logs, `m${n}.log`),
      stratified: true,
      checkout: { id: 'w2-T8-mt' },
    })

    expect([report.tested, report.killed]).toEqual([3, 3])
    expect(treeState(repo.root, repo.git)).toBe(before)
    expect(existsSync(join(repo.root, 'verify.out'))).toBe(false)
    expect(cwdsOf(cwds).includes(repo.root)).toBe(false)
    expect(redcheckDirs(repo.root)).toEqual([])
  })
})

describe('red-on-base and base replay as gates', () => {
  const BUG_SRC = 'export const cap = (n) => n\n'
  const FIXED_SRC = 'export const cap = (n) => Math.min(n, 10)\n'
  const RED_TEST = "import { cap } from '../src/cap.mjs'\nif (cap(11) !== 10) throw new Error('cap')\n"
  const GREEN_TEST = "import { cap } from '../src/cap.mjs'\nif (cap(3) !== 3) throw new Error('cap')\n"

  function bugfixRepo(): { repo: TempRepo; base: string } {
    const repo = tempRepo()
    repo.write('.gitignore', '.swarm/\n')
    repo.write('src/cap.mjs', BUG_SRC)
    const base = repo.commit('base')
    repo.write('src/cap.mjs', FIXED_SRC)
    return { repo, base }
  }

  function redFacts(repo: TempRepo, base: string, cwds: string): RedOnBaseFacts {
    return {
      mode: 'bugfix',
      repoRoot: repo.root,
      workerId: 'w1-T7',
      base,
      worktree: repo.root,
      editTargets: ['src/cap.mjs', 'test/cap.test.mjs'],
      verifyCmd: stamped(cwds, 'node test/cap.test.mjs'),
      logPath: join(tempDir(), 'red.log'),
    }
  }

  it('red-on-base: a test that fails on base passes the gate; one that passes there, or none, fails it; the worktree is only read', { timeout: SLOW }, async () => {
    const { repo, base } = bugfixRepo()
    const cwds = join(tempDir(), 'cwds.log')

    expect(verdictOf(await runOne(redOnBaseGate(), redFacts(repo, base, cwds)))).toEqual({ code: 'BUGFIX_MISSING_REGRESSION_TEST', class: ErrorClass.TASK_FAULT })

    repo.write('test/cap.test.mjs', RED_TEST)
    const before = treeState(repo.root, repo.git)
    expect(verdictOf(await runOne(redOnBaseGate(), redFacts(repo, base, cwds)))).toEqual(['pass'])
    expect(treeState(repo.root, repo.git)).toBe(before)

    repo.write('test/cap.test.mjs', GREEN_TEST)
    expect(verdictOf(await runOne(redOnBaseGate(), redFacts(repo, base, cwds)))).toEqual({ code: 'BUGFIX_TEST_PASSED_ON_BASE', class: ErrorClass.TASK_FAULT })
    expect(verdictOf(await runOne(redOnBaseGate(), { ...redFacts(repo, base, cwds), waived: true }))).toEqual(['waive'])
    expect(verdictOf(await runOne(redOnBaseGate(), { ...redFacts(repo, base, cwds), mode: 'feature' }))).toEqual([])
    expect(cwdsOf(cwds).length).toBeGreaterThan(0)
    expect(cwdsOf(cwds).includes(repo.root)).toBe(false)
    expect(redcheckDirs(repo.root)).toEqual([])
  })

  it('base replay: the base test failing against the new source is BASE_REGRESSION_BROKEN; the worktree is only read', { timeout: SLOW }, async () => {
    const repo = tempRepo()
    repo.write('.gitignore', '.swarm/\n')
    repo.write('src/cap.mjs', 'export const LIMIT = 10\n')
    repo.write('test/cap.test.mjs', "import { LIMIT } from '../src/cap.mjs'\nif (LIMIT !== 10) throw new Error('LIMIT')\n")
    const base = repo.commit('base')
    const cwds = join(tempDir(), 'cwds.log')
    const facts = (): BaseReplayFacts => ({
      repoRoot: repo.root,
      checkoutId: 'w1-T7-br',
      base,
      worktree: repo.root,
      editTargets: ['src/cap.mjs', 'test/cap.test.mjs'],
      verifyCmd: stamped(cwds, 'node test/cap.test.mjs'),
      logPath: join(tempDir(), 'replay.log'),
      timeoutMs: 30_000,
    })

    // Only the source changed: no legacy test was edited, so the gate does not apply.
    repo.write('src/cap.mjs', 'export const LIMIT = 5\n')
    expect(verdictOf(await runOne(baseReplayGate(), facts()))).toEqual([])

    repo.write('test/cap.test.mjs', "import { LIMIT } from '../src/cap.mjs'\nif (LIMIT !== 5) throw new Error('LIMIT')\n")
    const before = treeState(repo.root, repo.git)
    expect(verdictOf(await runOne(baseReplayGate(), facts()))).toEqual({ code: 'BASE_REGRESSION_BROKEN', class: ErrorClass.TASK_FAULT })
    expect(verdictOf(await runOne(baseReplayGate(), { ...facts(), breakingTestEditsAllowed: true }))).toEqual(['waive'])
    expect(treeState(repo.root, repo.git)).toBe(before)

    // A compatible change keeps the base test green.
    repo.write('src/cap.mjs', 'export const LIMIT = 10\nexport const MIN = 1\n')
    expect(verdictOf(await runOne(baseReplayGate(), facts()))).toEqual(['pass'])
    expect(cwdsOf(cwds).length).toBeGreaterThan(0)
    expect(cwdsOf(cwds).includes(repo.root)).toBe(false)
    expect(redcheckDirs(repo.root)).toEqual([])
  })
})

describe('verdict branches pinned (S2)', () => {
  /** A repo whose working tree holds NEW_SRC (uncommitted) over BASE_SRC, and `test` as test/a.test.mjs. */
  function changedRepo(test: string): TempRepo {
    const repo = tempRepo()
    repo.write('.gitignore', '.swarm/\n')
    repo.write('src/a.mjs', BASE_SRC)
    repo.commit('base')
    repo.write('src/a.mjs', NEW_SRC)
    repo.write('test/a.test.mjs', test)
    return repo
  }
  // Checks only f(1, 1): the `&&` -> `||` mutant survives, the other two are killed.
  const PARTIAL_TEST = "import { f } from '../src/a.mjs'\nif (f(1, 1) !== true) throw new Error('f(1, 1)')\n"

  it('one surviving mutant of several is SURVIVING_MUTANT; a deferred file\'s survivor is not', { timeout: SLOW }, async () => {
    const repo = changedRepo(PARTIAL_TEST)
    let report: MutationReport | undefined
    const facts = mutantsFacts(repo.root, repo.root, 'node test/a.test.mjs', r => (report = r))
    expect(verdictOf(await runOne(mutantsGate(), facts))).toEqual({ code: 'SURVIVING_MUTANT', class: ErrorClass.TASK_FAULT })
    expect([report?.tested, report?.killed, report?.survivors.length]).toEqual([3, 2, 1])
    expect(verdictOf(await runOne(mutantsGate(), { ...facts, deferredFiles: new Set(['src/a.mjs']) }))).toEqual(['pass'])
  })

  it('a wiring task is waived without running its verify', { timeout: SLOW }, async () => {
    const repo = changedRepo(NEW_TEST)
    const cwds = join(tempDir(), 'cwds.log')
    expect(verdictOf(await runOne(mutantsGate(), { ...mutantsFacts(repo.root, repo.root, stamped(cwds, 'node test/a.test.mjs')), mode: 'wiring' }))).toEqual(['waive'])
    expect(cwdsOf(cwds)).toEqual([])
  })

  it('a site file whose bytes the checkout cannot hold is PROOF_CHECKOUT_DIVERGED (SYSTEMIC), never a pass', { timeout: SLOW }, async () => {
    const repo = tempRepo()
    repo.write('.gitignore', '.swarm/\nlocal/\n')
    repo.write('src/a.mjs', BASE_SRC)
    repo.commit('base')
    // src/a.mjs becomes a link into an ignored directory: the checkout gets a dangling link.
    repo.write('local/a.mjs', NEW_SRC)
    rmSync(join(repo.root, 'src/a.mjs'))
    symlinkSync('../local/a.mjs', join(repo.root, 'src/a.mjs'))
    const before = treeState(repo.root, repo.git)
    expect(verdictOf(await runOne(mutantsGate(), mutantsFacts(repo.root, repo.root, 'true')))).toEqual({ code: 'PROOF_CHECKOUT_DIVERGED', class: ErrorClass.SYSTEMIC })
    expect(treeState(repo.root, repo.git)).toBe(before)
    expect(redcheckDirs(repo.root)).toEqual([])
  })

  it('red-on-base: a verify that cannot run on base is BUGFIX_RED_CHECK_INCONCLUSIVE, not a pass', { timeout: SLOW }, async () => {
    const repo = tempRepo()
    repo.write('.gitignore', '.swarm/\n')
    repo.write('src/cap.mjs', 'export const cap = (n) => n\n')
    const base = repo.commit('base')
    repo.write('src/cap.mjs', 'export const cap = (n) => Math.min(n, 10)\n')
    repo.write('test/cap.test.mjs', "import { cap } from '../src/cap.mjs'\nif (cap(11) !== 10) throw new Error('cap')\n")
    const facts: RedOnBaseFacts = {
      mode: 'bugfix',
      repoRoot: repo.root,
      workerId: 'w1-T7',
      base,
      worktree: repo.root,
      editTargets: ['src/cap.mjs', 'test/cap.test.mjs'],
      // Exit 127: the runner is missing, so a red proves nothing about the fix.
      verifyCmd: 'cswarm-no-such-runner test/cap.test.mjs',
      logPath: join(tempDir(), 'red.log'),
    }
    expect(verdictOf(await runOne(redOnBaseGate(), facts))).toEqual({ code: 'BUGFIX_RED_CHECK_INCONCLUSIVE', class: ErrorClass.TASK_FAULT })
  })

  it('base replay does not apply when only a legacy test changed (no source)', { timeout: SLOW }, async () => {
    const repo = tempRepo()
    repo.write('.gitignore', '.swarm/\n')
    repo.write('src/cap.mjs', 'export const LIMIT = 10\n')
    repo.write('test/cap.test.mjs', "import { LIMIT } from '../src/cap.mjs'\nif (LIMIT !== 10) throw new Error('LIMIT')\n")
    const base = repo.commit('base')
    repo.write('test/cap.test.mjs', "import { LIMIT } from '../src/cap.mjs'\nif (LIMIT < 1) throw new Error('LIMIT')\n")
    const cwds = join(tempDir(), 'cwds.log')
    const facts: BaseReplayFacts = {
      repoRoot: repo.root,
      checkoutId: 'w1-T7-br',
      base,
      worktree: repo.root,
      editTargets: ['src/cap.mjs', 'test/cap.test.mjs'],
      verifyCmd: stamped(cwds, 'node test/cap.test.mjs'),
      logPath: join(tempDir(), 'replay.log'),
      timeoutMs: 30_000,
    }
    expect(verdictOf(await runOne(baseReplayGate(), facts))).toEqual([])
    expect(cwdsOf(cwds)).toEqual([])
  })
})

describe('the throwaway checkout mirrors the source worktree (S3, S4)', () => {
  const holds = (root: string, file: string): string => readFileSync(join(root, file), 'utf8')

  it('a directory that became a file, and a file that became a directory, are copied as they are now', { timeout: SLOW }, async () => {
    const repo = tempRepo()
    repo.write('.gitignore', '.swarm/\n')
    repo.write('dir2file/a.txt', 'old\n')
    repo.write('file2dir', 'old\n')
    repo.commit('base')
    rmSync(join(repo.root, 'dir2file'), { recursive: true })
    repo.write('dir2file', 'now a file\n')
    rmSync(join(repo.root, 'file2dir'))
    repo.write('file2dir/b.txt', 'now in a dir\n')
    const seen = await withProofCheckout({ repoRoot: repo.root, worktree: repo.root, id: 'w1-T7-tc', files: ['dir2file', 'file2dir/b.txt'] }, async path => [holds(path, 'dir2file'), holds(path, 'file2dir/b.txt')])
    expect(seen).toEqual(['now a file\n', 'now in a dir\n'])
    expect(redcheckDirs(repo.root)).toEqual([])
  })

  it('a staged-new test is in the copy\'s index, and skip-worktree and assume-unchanged edits are copied', { timeout: SLOW }, async () => {
    const repo = tempRepo()
    repo.write('.gitignore', '.swarm/\n')
    repo.write('src/a.mjs', BASE_SRC)
    repo.write('cfg/skip.txt', 'base\n')
    repo.write('cfg/assume.txt', 'base\n')
    repo.commit('base')
    repo.write('src/a.mjs', NEW_SRC)
    repo.write('test/a.test.mjs', NEW_TEST)
    repo.git('add', 'test/a.test.mjs')
    repo.write('cfg/skip.txt', 'local\n')
    repo.write('cfg/assume.txt', 'local\n')
    repo.git('update-index', '--skip-worktree', 'cfg/skip.txt')
    repo.git('update-index', '--assume-unchanged', 'cfg/assume.txt')
    const before = treeState(repo.root, repo.git)
    const logs = tempDir()
    // Each guard fails the unmutated control in a copy that lacks it (PROOF_CHECKOUT_DIVERGED).
    const verifyCmd = 'git ls-files --error-unmatch test/a.test.mjs && grep -qx local cfg/skip.txt && grep -qx local cfg/assume.txt && node test/a.test.mjs'
    const report = await runMicroMutation({
      repoRoot: repo.root,
      worktree: repo.root,
      sites: findMutationSites([{ file: 'src/a.mjs', line: 1, text: NEW_SRC.trimEnd() }]),
      verifyCmd,
      baselineMs: 200,
      logPathOf: n => join(logs, `m${n}.log`),
      stratified: true,
      checkout: { id: 'w1-T7-ix' },
    })
    expect([report.tested, report.killed]).toEqual([3, 3])
    expect(treeState(repo.root, repo.git)).toBe(before)
    expect(redcheckDirs(repo.root)).toEqual([])
  })
})
