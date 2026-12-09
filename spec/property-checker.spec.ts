// Zero-trust BFS property checker: real-export binding, boundary injection, refusal immutability,
// non-vacuity, liveness (trap SCC / strict fairness / bounded) and the receipt line.
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  canonicalSerialize,
  checkPropertyModel,
  expandInputs,
  formatPropertyReceipt,
  main,
  parsePropertyReceipts,
  PROPERTY_FAILURE_CODES,
  tarjanScc,
} from '../supervisor/property-checker'
import { cleanupTemp, forbidNetwork, tempDir } from './helpers'

beforeEach(() => forbidNetwork())
afterEach(() => {
  vi.restoreAllMocks()
  cleanupTemp()
})

const BANK = `
export function withdraw(balance, amount) {
  if (!Number.isInteger(amount) || amount <= 0) throw new Error('bad amount')
  if (amount > balance) throw new Error('insufficient funds')
  return balance - amount
}
export function deposit(balance, amount) {
  if (!Number.isInteger(amount) || amount <= 0) throw new Error('bad amount')
  if (balance + amount > 20) throw new Error('over cap')
  return balance + amount
}
export function reset() { return 0 }
`
// Bug: never rejects amount <= 0 or a fractional amount.
const BUGGY_BANK = BANK.replace("if (!Number.isInteger(amount) || amount <= 0) throw new Error('bad amount')\n  if (amount > balance)", 'if (amount > balance)')

type Parts = { targets?: string; withdraw?: string; deposit?: string; extraActions?: string; liveness?: string; extra?: string }

function bankModel(p: Parts = {}): string {
  return `
let api
export default {
  name: 'bank',
  targetExports: ${p.targets ?? "[{ modulePath: 'src/bank.mjs', symbols: ['withdraw', 'deposit', 'reset'] }]"},
  bind(exports) { api = exports['src/bank.mjs'] },
  initialStates: [{ balance: 0 }],
  actions: {
    withdraw: ${p.withdraw ?? `{
      inputs: [5, 10],
      precondition: (s, a) => Number.isInteger(a) && a > 0 && a <= s.balance,
      step: (s, a) => ({ balance: api.withdraw(s.balance, a) }),
      postcondition: (before, a, after) => after.balance === before.balance - a,
    }`},
    deposit: ${p.deposit ?? `{
      inputs: [5, 10],
      precondition: (s, a) => s.balance + a <= 20,
      step: (s, a) => ({ balance: api.deposit(s.balance, a) }),
    }`},
    ${p.extraActions ?? ''}
  },
  invariants: { nonNegative: s => s.balance >= 0, capped: s => s.balance <= 20 },
  liveness: ${p.liveness ?? "{ canEmpty: { isGoal: s => s.balance === 0 } }"},
  ${p.extra ?? ''}
}
`
}

function setup(files: Record<string, string>): { repo: string; model: string } {
  const repo = tempDir()
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), content)
  }
  return { repo, model: join(repo, 'models', 'm.model.mjs') }
}

async function run(modelSrc: string, opts: { bank?: string; maxStates?: number; requireLiveness?: boolean; files?: Record<string, string> } = {}) {
  const { repo, model } = setup({ 'src/bank.mjs': opts.bank ?? BANK, 'models/m.model.mjs': modelSrc, ...opts.files })
  return checkPropertyModel({ modelPath: model, repo, ...(opts.maxStates === undefined ? {} : { maxStates: opts.maxStates }), ...(opts.requireLiveness === true ? { requireLiveness: true } : {}) })
}

const MACHINE = `
export function advance(v) { if (v >= 3) throw new Error('done'); return v + 1 }
export function jump(v) { if (v !== 1) throw new Error('no'); return 10 }
export function spin(v) { if (v < 10) throw new Error('no'); return v === 10 ? 11 : 10 }
export function toggle(v) { if (v > 1) throw new Error('no'); return 1 - v }
export function finish(v) { if (v !== 1) throw new Error('no'); return 2 }
`

function machineModel(actions: string, goal: string, fairness = 'weak'): string {
  return `
let m
export const model = {
  targetExports: [{ modulePath: 'src/machine.mjs', symbols: ['advance', 'jump', 'spin', 'toggle', 'finish'] }],
  bind(e) { m = e['src/machine.mjs'] },
  initialStates: () => [0],
  actions: { ${actions} },
  invariants: {},
  liveness: { reachGoal: { isGoal: v => ${goal}, fairness: '${fairness}' } },
}
`
}
const act = (name: string, guard: string) => `${name}: { inputs: [null], precondition: v => ${guard}, step: v => m.${name}(v) },`

describe('property checker: exploration and liveness', () => {
  it('passes exhaustively with liveness proved and counts real calls', async () => {
    const r = await run(bankModel())
    expect(r.code).toBeNull()
    expect(r.ok).toBe(true)
    expect(r.assurance_level).toBe('exhaustive')
    expect(r.liveness_verdict).toBe('proved')
    expect(r.states_visited).toBe(5)
    expect(r.truncated).toBe(false)
    expect(r.frontier_remaining).toBe(0)
    expect(r.actions.withdraw?.valid).toBeGreaterThan(0)
    expect(r.actions.withdraw?.refused).toBeGreaterThan(0)
    expect(r.target_files).toEqual(['src/bank.mjs'])
    expect(r.target_calls['src/bank.mjs#withdraw']).toBeGreaterThan(0)
    expect(r.target_calls['src/bank.mjs#reset']).toBe(0)
  })

  it('finds a planted trap SCC with a shortest stem and its cycle', async () => {
    const { repo, model } = setup({
      'src/machine.mjs': MACHINE,
      'models/m.model.mjs': machineModel(act('advance', 'v < 3') + act('jump', 'v === 1') + act('spin', 'v >= 10'), 'v === 3'),
    })
    const r = await checkPropertyModel({ modelPath: model, repo })
    expect(r.code).toBe('LIVENESS_DEAD_END_OR_TRAP_SCC')
    expect(r.liveness_verdict).toBe('violated')
    expect(r.counterexample?.trace.map(s => s.action)).toEqual(['advance', 'jump'])
    expect(r.counterexample?.state).toBe('10')
    expect(r.counterexample?.cycle?.map(s => s.action)).toEqual(['spin', 'spin'])
  })

  it('reports a dead end, and strict fairness rejects a non-goal cycle that weak fairness allows', async () => {
    const dead = setup({ 'src/machine.mjs': MACHINE, 'models/m.model.mjs': machineModel(act('advance', 'v < 3') + act('jump', 'v === 1'), 'v === 3') })
    const d = await checkPropertyModel({ modelPath: dead.model, repo: dead.repo })
    expect(d.code).toBe('LIVENESS_DEAD_END_OR_TRAP_SCC')
    expect(d.counterexample?.dead_end).toBe(true)

    const actions = act('toggle', 'v <= 1') + act('finish', 'v === 1')
    const weak = setup({ 'src/machine.mjs': MACHINE, 'models/m.model.mjs': machineModel(actions, 'v === 2') })
    expect((await checkPropertyModel({ modelPath: weak.model, repo: weak.repo })).liveness_verdict).toBe('proved')
    const strict = setup({ 'src/machine.mjs': MACHINE, 'models/m.model.mjs': machineModel(actions, 'v === 2', 'strict') })
    const s = await checkPropertyModel({ modelPath: strict.model, repo: strict.repo })
    expect(s.code).toBe('LIVENESS_DEAD_END_OR_TRAP_SCC')
    expect(s.counterexample?.cycle?.map(x => x.action)).toEqual(['toggle', 'toggle'])
  })

  it('a state cap makes the run bounded; required liveness then cannot be decided', async () => {
    const bounded = await run(bankModel(), { maxStates: 4 })
    expect(bounded.ok).toBe(true)
    expect(bounded.truncated).toBe(true)
    expect(bounded.frontier_remaining).toBeGreaterThan(0)
    expect(bounded.assurance_level).toBe('bounded')
    expect(bounded.liveness_verdict).toBe('undecided_on_bounded')
    const required = await run(bankModel(), { maxStates: 4, requireLiveness: true })
    expect(required.code).toBe('BOUNDED_CANNOT_DECIDE_LIVENESS')
    const flagged = await run(bankModel({ liveness: '{ canEmpty: { isGoal: s => s.balance === 0, required: true } }' }), { maxStates: 4 })
    expect(flagged.code).toBe('BOUNDED_CANNOT_DECIDE_LIVENESS')
  })
})

describe('property checker: boundaries and refusals', () => {
  it('injected boundaries catch a bug the user values 5 and 10 miss', async () => {
    const withdraw = (inject: boolean) => `{
      inputs: { kind: 'number', values: [5, 10], injectBoundaries: ${inject} },
      precondition: (s, a) => Number.isInteger(a) && a > 0 && a <= s.balance,
      step: (s, a) => ({ balance: api.withdraw(s.balance, a) }),
    }`
    expect((await run(bankModel({ withdraw: withdraw(false) }), { bank: BUGGY_BANK })).ok).toBe(true)
    const r = await run(bankModel({ withdraw: withdraw(true) }), { bank: BUGGY_BANK })
    expect(r.code).toBe('SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION')
    expect(r.counterexample?.trace).toEqual([{ action: 'withdraw', input: '0' }])
    expect(r.counterexample?.state).toBe('{"balance":0}')
  })

  it('expands descriptors deterministically', () => {
    expect(expandInputs([3, 3])).toEqual([3, 3])
    expect(expandInputs({ kind: 'number', values: [5, 10] })).toEqual([5, 10, 0, -1, 1, -0.5, 0.5])
    expect(expandInputs({ kind: 'integer', values: [5], min: 1, max: 10 })).toEqual([5, 0, 1, 10, 11])
    expect(expandInputs({ kind: 'number', values: [5], min: 1, max: 10 })).toEqual([5, 0, 1, 0.5, 10, 11])
    expect(expandInputs({ kind: 'string', values: ['a', ''] })).toEqual(['a', '', ' '])
    expect(expandInputs({ kind: 'array', values: [[7, 8]] })).toEqual([[7, 8], [], [7, 7]])
    expect(expandInputs({ kind: 'string', values: ['a'], injectBoundaries: false })).toEqual(['a'])
  })

  it('a silent no-op or a state mutation on a refused precondition fails', async () => {
    const noop = await run(bankModel({ withdraw: `{ inputs: [5], precondition: (s, a) => a <= s.balance,
      step: (s, a) => { try { return { balance: api.withdraw(s.balance, a) } } catch { return s } } }` }))
    expect(noop.code).toBe('SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION')
    expect(noop.counterexample?.trace).toEqual([{ action: 'withdraw', input: '5' }])
    const mutation = await run(bankModel({ withdraw: `{ inputs: [5], precondition: (s, a) => a <= s.balance,
      step: (s, a) => { s.audit = [a]; return { balance: api.withdraw(s.balance, a) } } }` }))
    expect(mutation.code).toBe('SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION')
    expect(mutation.message).toContain('mutated')
  })

  it('throw, postcondition, invariant and seam failures carry shortest traces', async () => {
    const threw = await run(bankModel({ deposit: `{ inputs: [5], precondition: () => true, step: (s, a) => ({ balance: api.deposit(s.balance, a) }) }` }))
    expect(threw.code).toBe('STEP_THREW_ON_VALID_PRECONDITION')
    expect(threw.counterexample?.trace.map(s => s.action)).toEqual(['deposit', 'deposit', 'deposit', 'deposit', 'deposit'])
    const post = await run(bankModel({ deposit: `{ inputs: [5], precondition: (s, a) => s.balance + a <= 20,
      step: (s, a) => ({ __cswarm_next: { balance: api.deposit(s.balance, a) }, result: 'ok' }), postcondition: (b, a, after, result) => result === 'ok' && after.balance === b.balance } ` }))
    expect(post.code).toBe('POSTCONDITION_FAILED')
    const inv = await run(bankModel({ extra: '', liveness: '{}', deposit: `{ inputs: [5], precondition: (s, a) => s.balance + a <= 20, step: (s, a) => { s.balance = api.deposit(s.balance, a) * 2 } }` }))
    expect(inv.code).toBe('INVARIANT_VIOLATED')
    expect(inv.message).toContain('capped')
    expect(inv.counterexample?.trace).toHaveLength(2)
    const seam = await run(bankModel({ extra: "seam: { blocks: ['deposit'], handoffInvariant: (b, action, a, after) => after.balance < 15 }" }))
    expect(seam.code).toBe('SEAM_HANDOFF_VIOLATED')
    expect(seam.counterexample?.trace.map(s => s.action)).toEqual(['deposit', 'deposit'])
  })
})

describe('property checker: real binding and non-vacuity', () => {
  it('a shadow model that never calls the real export, or a missing symbol, fails', async () => {
    const shadow = await run(bankModel({ withdraw: `{ inputs: [5], precondition: (s, a) => a <= s.balance,
      step: (s, a) => { if (a > s.balance) throw new Error('no'); return { balance: s.balance - a } } }`, deposit: `{ inputs: [5], precondition: (s, a) => s.balance + a <= 20,
      step: (s, a) => { if (s.balance + a > 20) throw new Error('no'); return { balance: s.balance + a } } }` }))
    expect(shadow.code).toBe('SHADOW_MODEL_NO_TARGET_CALL')
    expect(shadow.target_calls['src/bank.mjs#withdraw']).toBe(0)
    const missing = await run(bankModel({ targets: "[{ modulePath: 'src/bank.mjs', symbols: ['withdraw', 'nope'] }]" }))
    expect(missing.code).toBe('SHADOW_MODEL_NO_TARGET_CALL')
    expect(missing.message).toContain('nope')
    const none = await run(bankModel({ targets: '[]' }))
    expect(none.code).toBe('SHADOW_MODEL_NO_TARGET_CALL')
  })

  it('dead transitions and unexercised guards refuse exhaustive status', async () => {
    const dead = await run(bankModel({ extraActions: "freeze: { inputs: [1], precondition: () => false, step: () => { throw new Error('frozen') } }," }))
    expect(dead.code).toBe('VACUOUS_DEAD_TRANSITION')
    expect(dead.assurance_level).toBe('bounded')
    const total = 'reset: { inputs: [null], precondition: () => true, step: () => ({ balance: api.reset() }) TOTAL },'
    const guard = await run(bankModel({ extraActions: total.replace(' TOTAL', '') }))
    expect(guard.code).toBe('VACUOUS_UNEXERCISED_GUARD')
    const allowed = await run(bankModel({ extraActions: total.replace(' TOTAL', ', allowTotalPrecondition: true') }))
    expect(allowed.ok).toBe(true)
    expect(allowed.target_calls['src/bank.mjs#reset']).toBeGreaterThan(0)
  })

  it('rejects targets in test dirs, test files, .swarm, or outside the repo', async () => {
    const outside = tempDir()
    writeFileSync(join(outside, 'bank.mjs'), BANK)
    for (const path of ['tests/bank.mjs', 'src/bank.test.mjs', '.swarm/bank.mjs', '../bank.mjs', 'src/link.mjs']) {
      const { repo, model } = setup({
        'src/bank.mjs': BANK,
        'tests/bank.mjs': BANK,
        'src/bank.test.mjs': BANK,
        '.swarm/bank.mjs': BANK,
        'models/m.model.mjs': bankModel({ targets: `[{ modulePath: '${path}', symbols: ['withdraw'] }]` }),
      })
      symlinkSync(join(outside, 'bank.mjs'), join(repo, 'src', 'link.mjs'))
      const r = await checkPropertyModel({ modelPath: model, repo })
      expect(r.code, path).toBe('TARGET_EXPORT_INVALID_PATH')
      expect(r.target_calls).toEqual({})
    }
  })
})

describe('property checker: helpers, receipt and CLI', () => {
  it('canonicalSerialize distinguishes what JSON conflates; tarjanScc finds components', () => {
    expect(canonicalSerialize({ b: 1, a: [undefined, NaN, -0, 0] })).toBe('{"a":[undefined,NaN,-0,0],"b":1}')
    expect(canonicalSerialize({ a: undefined })).not.toBe(canonicalSerialize({}))
    expect(canonicalSerialize(new Set([2, 1]))).toBe(canonicalSerialize(new Set([1, 2])))
    expect(canonicalSerialize(new Map([['x', 1n]]))).toBe('Map{"x"=>1n}')
    expect(canonicalSerialize(new Date(0))).toBe('Date(1970-01-01T00:00:00.000Z)')
    const comps = tarjanScc(5, [[1], [2], [0], [4], []]).map(c => c.join(','))
    expect(comps.sort()).toEqual(['0,1,2', '3', '4'])
  })

  it('formats and parses receipts; malformed or inconsistent lines are ignored', async () => {
    const r = await run(bankModel())
    const line = formatPropertyReceipt(r)
    expect(line.startsWith('[CSWARM_PROPERTY_RECEIPT] {')).toBe(true)
    const failed = await run(bankModel({ targets: '[]' }))
    const log = ['noise', `2026-12-10T00:00:00Z ${line}`, formatPropertyReceipt(failed), '[CSWARM_PROPERTY_RECEIPT] {bad json', line.replace('"exhaustive"', '"bounded"'), line.replace(/"target_calls":\{[^}]*\}/, '"target_calls":{}')].join('\n')
    const parsed = parsePropertyReceipts(log)
    expect(parsed).toHaveLength(2)
    expect(parsed[0]).toMatchObject({ schema: 1, model: 'bank', ok: true, code: null, assurance_level: 'exhaustive', liveness_verdict: 'proved', states_visited: 5 })
    expect(parsed[1]).toMatchObject({ ok: false, code: 'SHADOW_MODEL_NO_TARGET_CALL' })
    expect(PROPERTY_FAILURE_CODES).toContain('PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS')
  })

  it('main prints the receipt and exits 0 / 1 / 2', async () => {
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => ((out += String(chunk)), true))
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const good = setup({ 'src/bank.mjs': BANK, 'models/m.model.mjs': bankModel() })
    expect(await main(['--model', good.model, '--repo', good.repo, '--json'])).toBe(0)
    expect(parsePropertyReceipts(out)).toHaveLength(1)
    expect(JSON.parse(out.trim().split('\n')[1] as string)).toMatchObject({ ok: true, states_visited: 5 })

    out = ''
    const bad = setup({ 'src/bank.mjs': BUGGY_BANK, 'models/m.model.mjs': bankModel({ withdraw: "{ inputs: { kind: 'number', values: [5] }, precondition: (s, a) => Number.isInteger(a) && a > 0 && a <= s.balance, step: (s, a) => ({ balance: api.withdraw(s.balance, a) }) }" }) })
    expect(await main(['--model', bad.model, '--repo', bad.repo, '--max-states', '50', '--max-depth', '10'])).toBe(1)
    expect(parsePropertyReceipts(out)[0]?.code).toBe('SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION')
    expect(out).toContain('counterexample')

    expect(await main(['--repo', good.repo])).toBe(2)
    expect(await main(['--model', good.model, '--bogus'])).toBe(2)
  })
})
