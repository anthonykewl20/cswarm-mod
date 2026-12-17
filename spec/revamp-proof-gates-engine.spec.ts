// #27 (E10.4, audit engine M5) at the engine level: a real mission's micro-mutation gate and the
// property-sensitivity check (the task's and the wave PR-* proof's) run every mutant in a throwaway
// `_redcheck-*` checkout, never in the worker's or the staging worktree; a control run that is red
// or times out there stops the run typed (never a pass). No model, no network: scripted agents.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ErrorClass, classOfCode } from '../shared/errors'
import type { TaskPacket } from '../shared/schemas'
import { PLUGIN_ROOT } from '../supervisor/support'
import type { AgentTransportRequest } from '../supervisor/transport'
import { ScriptedTransport, anchorOf, cand, engineFor, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, tempDir } from './helpers'

const SLOW = 60_000

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')

/** A vitest-shaped runner (the gates need a test-runner verify): imports every test/*.test.mjs. */
const RUNNER = {
  'bin/vitest': 'node test/run.mjs\n',
  'test/run.mjs': [
    "import { readdirSync } from 'node:fs'",
    "for (const file of readdirSync('test').filter(name => name.endsWith('.test.mjs')).sort()) await import(`./${file}`)",
    "console.log('Tests 1 passed (1)')",
    '',
  ].join('\n'),
}

/** A worker that writes the given files and reports DONE. */
const writes =
  (files: Record<string, string>) =>
  (req: AgentTransportRequest): Partial_ => {
    for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
    const task = req.task as TaskPacket
    return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: task.verify_cmd, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
  }

const wt = (root: string): string => join(root, '.swarm', 'wt')
const redcheckDirs = (root: string): string[] => (existsSync(wt(root)) ? readdirSync(wt(root)).filter(name => name.startsWith('_redcheck-')) : [])

describe('a mission never runs a mutant in the worker or staging worktree (M5)', () => {
  // The bank fixture of phase 13: the worker adds the `amount < 1 ||` guard; the model proves it.
  const BANK = 'export function withdraw(balance, amount) {\n  if (amount < 1 || amount > balance) return { refused: true }\n  return balance - amount\n}\n'
  const BASE_BANK = BANK.replace('amount < 1 || ', '')
  const MODEL = [
    'let bank',
    'export default {',
    "  name: 'bank',",
    "  targetExports: [{ modulePath: 'src/bank.mjs', symbols: ['withdraw'] }],",
    "  bind(e) { bank = e['src/bank.mjs'] },",
    '  initialStates: [6],',
    '  actions: {',
    '    withdraw: {',
    "      inputs: { kind: 'integer', values: [2, 3], min: 1, max: 6 },",
    '      precondition: (b, a) => Number.isInteger(a) && a >= 1 && a <= b,',
    '      step: (b, a) => bank.withdraw(b, a),',
    '      postcondition: (before, a, after) => after === before - a,',
    '    },',
    '  },',
    '  invariants: { nonNegative: b => b >= 0 },',
    '}',
    '',
  ].join('\n')
  const TEST = [
    "import { withdraw } from '../src/bank.mjs'",
    "const eq = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(what) }",
    "eq(withdraw(6, 1), 5, 'one')",
    "eq(withdraw(6, 0), { refused: true }, 'zero')",
    "eq(withdraw(6, 6), 0, 'all')",
    "eq(withdraw(6, 7), { refused: true }, 'over')",
    '',
  ].join('\n')

  it('micro-mutation, the task property check and the PR-1 property proof each mutate only a removed _redcheck checkout', { timeout: SLOW }, async () => {
    const repo = repoWith({ ...RUNNER, 'src/bank.mjs': BASE_BANK, 'proofs/bank.model.mjs': MODEL, 'test/bank.test.mjs': TEST })
    const marks = join(tempDir(), 'marks.log')
    // Every verify logs `<cwd>|<sha of src/bank.mjs>|<git status of cwd>`; under a mutant (bytes that
    // are neither the base nor the worker's) it also writes stray.txt into its cwd.
    const marked = (cmd: string): string =>
      `h=$(sha256sum src/bank.mjs | cut -c1-64); echo "$PWD|$h|$(git status --porcelain=v1 --untracked-files=all | tr '\\n' ',')" >> '${marks}'; ` +
      `[ "$h" = "${sha(BANK)}" ] || [ "$h" = "${sha(BASE_BANK)}" ] || echo x > stray.txt; ${cmd}`
    const prop = `node ${join(PLUGIN_ROOT, 'dist', 'property-check.mjs')} --model proofs/bank.model.mjs --repo .`
    const t1 = { ...cand('T1', { edit_targets: ['src/bank.mjs'], verify_cmd: marked(`${prop} && sh bin/vitest run`), produces_proofs: ['PR-1'] }), task_mode: 'feature' }
    const run = await runMission(
      repo,
      missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: marked(prop) }])),
      new ScriptedTransport({ orchestrator: req => planVia(req, [t1] as never), worker: writes({ 'src/bank.mjs': BANK }) }),
      { mutantCap: 4 },
    )

    expect(run.result.status, run.result.reason).toBe('DONE')
    const decisions = run.board.decisions.map(item => item.decision)
    expect(decisions.filter(text => /^(MICRO_MUTATION w1-T1|PROPERTY_MUTANTS (T1|PR-1)): [1-9]\d* killed/.test(text)).length).toBe(3)

    const lines = readFileSync(marks, 'utf8').split('\n').filter(Boolean).map(line => line.split('|'))
    const mutated = lines.filter(([, hash]) => hash !== sha(BANK) && hash !== sha(BASE_BANK))
    // Mutants ran for all three checks, every one in a throwaway checkout.
    for (const check of ['_redcheck-w1-T1-mt-', '_redcheck-T1-pm-', '_redcheck-PR-1-pm-']) expect(mutated.some(([cwd]) => cwd?.startsWith(join(wt(repo.root), check)))).toBe(true)
    expect(mutated.filter(([cwd]) => !cwd?.startsWith(join(wt(repo.root), '_redcheck-')))).toEqual([])
    // Every run in the worker's or the staging worktree saw a clean tree, or only the worker's change.
    const inPlace = lines.filter(([cwd]) => cwd === join(wt(repo.root), 'w1-T1') || cwd === join(wt(repo.root), '_staging'))
    expect(inPlace.map(([, , status]) => status ?? '')).toEqual(inPlace.map(([cwd, hash]) => (cwd?.endsWith('w1-T1') && hash === sha(BANK) ? ' M src/bank.mjs,' : '')))
    // The staging worktree ran PR-1 on the worker's bytes, after every gate of T1.
    expect(inPlace.filter(([cwd, hash]) => cwd?.endsWith('_staging') && hash === sha(BANK)).length).toBe(1)
    // The merged result holds exactly the worker's bytes and no file a mutant run wrote.
    expect(repo.git('show', `${run.board.staging_branch}:src/bank.mjs`)).toBe(BANK.trimEnd())
    expect(repo.git('diff', '--name-only', run.board.base_commit, run.board.staging_branch).split('\n').filter(Boolean)).toEqual(['src/bank.mjs'])
    expect(redcheckDirs(repo.root)).toEqual([])
  })
})

describe('a control run red or timed out in the throwaway checkout stops the run typed (S1)', () => {
  const SRC = 'export const f = (a, b) => a === b && a >= 1\n'
  const TEST = "import { f } from '../src/a.mjs'\nif (f(1, 1) !== true || f(1, 2) !== false || f(0, 0) !== false) throw new Error('f')\n"
  const plan = (verify: string) => (req: AgentTransportRequest) =>
    planVia(req, [{ ...cand('T1', { edit_targets: ['src/a.mjs', 'test/a.test.mjs'], verify_cmd: verify, produces_proofs: ['PR-1'] }), task_mode: 'feature' } as never])
  const transportFor = (verify: string) => new ScriptedTransport({ orchestrator: plan(verify), worker: writes({ 'src/a.mjs': SRC, 'test/a.test.mjs': TEST }) })

  it('PROOF_CHECKOUT_DIVERGED (SYSTEMIC): BLOCKED, never a pass, and the worker worktree is kept', { timeout: SLOW }, async () => {
    const repo = repoWith({ ...RUNNER, 'src/a.mjs': 'export const f = (a, b) => a === b\n' })
    // Green in the worker's worktree, red in any throwaway checkout (as a verify needing an ignored file is).
    const verify = 'case "$PWD" in *_redcheck-*) exit 3;; esac; sh bin/vitest run'
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])), transportFor(verify))

    expect(run.result.status, run.result.reason).toBe('BLOCKED')
    expect(run.result.reason?.split(':').slice(0, 2)).toEqual(['PROOF_CHECKOUT_DIVERGED', ' T1'])
    expect(classOfCode('PROOF_CHECKOUT_DIVERGED')).toBe(ErrorClass.SYSTEMIC)
    expect(existsSync(join(wt(repo.root), 'w1-T1', 'src', 'a.mjs'))).toBe(true)
    expect(readFileSync(join(wt(repo.root), 'w1-T1', 'src', 'a.mjs'), 'utf8')).toBe(SRC)
    expect(redcheckDirs(repo.root)).toEqual([])
  })

  it('PROOF_CONTROL_TIMEOUT (TRANSIENT): FAILED, never a pass, and --rerun-failed runs it again', { timeout: 90_000 }, async () => {
    const repo = repoWith({ ...RUNNER, 'src/a.mjs': 'export const f = (a, b) => a === b\n' })
    const flag = join(tempDir(), 'slow')
    writeFileSync(flag, '')
    // While the flag exists, the verify outlasts the control's 15 s floor in a throwaway checkout.
    const verify = `case "$PWD" in *_redcheck-*) if test -f '${flag}'; then sleep 40; fi;; esac; sh bin/vitest run`
    const transport = transportFor(verify)
    const engine = () => engineFor(repo, transport, [])
    const first = await engine().runMission(missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'true' }])))

    expect(first.status, first.reason).toBe('FAILED')
    expect(first.reason?.split(':').slice(0, 2)).toEqual(['PROOF_CONTROL_TIMEOUT', ' T1'])
    expect(classOfCode('PROOF_CONTROL_TIMEOUT')).toBe(ErrorClass.TRANSIENT)
    expect(redcheckDirs(repo.root)).toEqual([])

    rmSync(flag)
    const second = await engine().rerunFailed()
    expect(second.status, second.reason).toBe('DONE')
  })
})
