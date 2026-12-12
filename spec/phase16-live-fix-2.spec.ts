// FIX-LIVE-2 (live seam-live Run 2, BLOCKED PLAN_NOT_WRITTEN 64 s after approval, 0 tasks): the
// Opus orchestrator had to write a seam_contract for a 2-wave TS seam (plan-check demands one since
// P0-1a) but was never told its shape. It guessed {from_task, symbol, ...}, measure_task refused it
// field by field, and the 6 planning turns ran out. The prompt (rule 2c) now spells out the shape,
// and a wrong shape is refused with one hint line carrying it, so one turn fixes it. The schema
// stays strict: unknown keys are still refused and nothing is invented.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { SPEC_CARD_DATA_SHAPE_PLAYBOOKS, SPEC_CARD_PLAYBOOKS, SPEC_CARD_PROMPT_FIELDS, SPEC_CARD_SEAM_SHAPE, SPEC_CARD_WHY_MAX_CHARS } from '../shared/schemas'
import { parseCandidate } from '../supervisor/measure-task'
import { PLAN_CHECK_MISSING_SEAM, planCheck } from '../supervisor/plan-check'
import type { PlanCheckTask } from '../supervisor/plan-check'
import { repoImportsOf } from '../supervisor/plan-prep'
import { repoOneWaySignals } from '../supervisor/plan-waves'
import { ORCHESTRATOR_SYSTEM_PROMPT } from '../supervisor/prompts'
import { CswarmError, messageOf } from '../supervisor/support'
import { buildSessionTools } from '../supervisor/transport'
import { cand, repoWith } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const SHAPE = '{"upstream_files":["<repo path>"],"invariant":"<one line>"}'
const HINT = `$.spec_card.seam_contract: expected ${SHAPE}`

// The seam-live mission: wave 1 changes quota.ts's return type, wave 2's dispatcher.ts consumes it.
const QUOTA = 'export type QuotaResult = { ok: boolean; remaining: number }\nexport function checkQuota(used: number, limit: number): QuotaResult {\n  return { ok: used < limit, remaining: limit - used }\n}\n'
const DISPATCHER = "import { checkQuota } from './quota'\nexport function dispatch(used: number, limit: number): string {\n  return checkQuota(used, limit).ok ? 'sent' : 'held'\n}\n"

const CARD = {
  why: 'The dispatcher must read the new QuotaResult shape.',
  playbook: 'bugfix',
  door_type: 'two_way',
  verbatim_literals: [],
  boundary_matrix: [],
  error_partition: ['quota exceeded -> held', 'otherwise: sent'],
}

function dispatcherCandidate(seam: unknown): Record<string, unknown> {
  return {
    ...cand('T2-dispatcher', { edit_targets: ['src/dispatcher.ts'], read_only_refs: ['src/quota.ts'], depends_on: ['T1-quota'], contract: 'dispatch() reads checkQuota(...).ok from the QuotaResult object' }),
    spec_card: { ...CARD, seam_contract: seam },
  }
}

function refusalOf(value: unknown): CswarmError {
  try {
    parseCandidate(value)
  } catch (error) {
    if (error instanceof CswarmError) return error
    throw error
  }
  throw new Error('parseCandidate accepted the candidate')
}

/** The documented shape, its placeholders filled in. */
function documentedSeam(files: string[], invariant: string): unknown {
  return JSON.parse(SHAPE.replace('"<repo path>"', files.map(file => JSON.stringify(file)).join(',')).replace('<one line>', invariant))
}

describe('FIX-LIVE-2 · the orchestrator is told the seam_contract shape, and a wrong shape is refused with it', () => {
  it('1. the Run 2 card ({from_task, symbol, ...}) is INVALID_MANIFEST with the per-field errors and the shape hint, which the orchestrator sees', () => {
    const run2 = { from_task: 'T1-quota', symbol: 'checkQuota', change: 'returns QuotaResult', consumers: ['dispatch'] }
    const error = refusalOf(dispatcherCandidate(run2))
    expect(error.code).toBe('INVALID_MANIFEST')
    const details = error.details as string[]
    expect(details).toEqual(expect.arrayContaining([
      HINT,
      '$.spec_card.seam_contract.upstream_files: required field missing',
      '$.spec_card.seam_contract.invariant: required field missing',
      '$.spec_card.seam_contract.from_task: unknown field',
      '$.spec_card.seam_contract.symbol: unknown field',
    ]))
    expect(details.filter(line => line === HINT)).toHaveLength(1)
    // The tool result clips the details to the first few lines: the hint must be among them.
    expect(messageOf(error)).toContain(HINT)
    // Strict: a seam_contract carrying the right fields plus an unknown key is still refused.
    const extra = refusalOf(dispatcherCandidate({ upstream_files: ['src/quota.ts'], invariant: 'checkQuota returns QuotaResult', symbol: 'checkQuota' }))
    expect(extra.details).toEqual([HINT, '$.spec_card.seam_contract.symbol: unknown field'])
    // A non-object seam gets the same hint.
    expect(refusalOf(dispatcherCandidate('T1-quota')).details).toContain(HINT)
    // A valid card gets no hint.
    expect(() => parseCandidate(dispatcherCandidate({ upstream_files: ['src/quota.ts'], invariant: 'checkQuota returns QuotaResult' }))).not.toThrow()
  })

  it('2. rule 2c carries the exact shape, and the prompt plus tool schemas stays < 6,000 tokens', () => {
    expect(SPEC_CARD_SEAM_SHAPE).toBe(SHAPE)
    expect(ORCHESTRATOR_SYSTEM_PROMPT).toContain(`seam_contract ${SHAPE}`)
    const tools = buildSessionTools({ request: { role: 'opus_orchestrator' } } as never)
    const schemas = tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: z.toJSONSchema(z.object(tool.inputSchema as never)) }))
    const tokens = Math.ceil((Buffer.byteLength(ORCHESTRATOR_SYSTEM_PROMPT) + Buffer.byteLength(JSON.stringify(schemas))) / 3)
    expect(tokens).toBeLessThan(6_000)
  })

  it('3. a seam_contract in the documented shape passes measure_task validation and the plan-check seam rule (2-task TS seam)', () => {
    const repo = repoWith({ 'src/quota.ts': QUOTA, 'src/dispatcher.ts': DISPATCHER })
    const quota = cand('T1-quota', { edit_targets: ['src/quota.ts'], contract: 'checkQuota returns a QuotaResult object instead of a boolean' })
    const checkOf = (tasks: PlanCheckTask[]) => planCheck({ tasks, missionLiterals: [], importsOf: repoImportsOf(repo.root), oneWaySignals: repoOneWaySignals(repo.root) })
    const upstream = { ...quota, spec_card: { ...CARD, why: 'checkQuota returns a QuotaResult object.' } }
    // Without a seam_contract the import edge src/dispatcher.ts -> src/quota.ts is caught.
    const { seam_contract: _none, ...bare } = dispatcherCandidate(undefined).spec_card as Record<string, unknown>
    const unsealed = { ...dispatcherCandidate(undefined), spec_card: bare } as unknown as PlanCheckTask
    expect(checkOf([upstream as PlanCheckTask, unsealed]).map(issue => issue.code)).toEqual([PLAN_CHECK_MISSING_SEAM])
    // The documented shape: measure_task parses it unchanged, and plan-check accepts the parsed card.
    const seam = documentedSeam(['src/quota.ts'], 'checkQuota(used, limit) returns QuotaResult {ok, remaining}, not a boolean')
    const parsed = parseCandidate(dispatcherCandidate(seam))
    expect(parsed.specCard?.seam_contract).toEqual({ upstream_files: ['src/quota.ts'], invariant: 'checkQuota(used, limit) returns QuotaResult {ok, remaining}, not a boolean' })
    const sealed = { ...dispatcherCandidate(seam), spec_card: parsed.specCard } as unknown as PlanCheckTask
    expect(checkOf([upstream as PlanCheckTask, sealed])).toEqual([])
  })

  it('4. PLAN_CHECK_MISSING_SEAM names the same shape (depends_on edge and import edge)', () => {
    const repo = repoWith({ 'src/quota.ts': QUOTA, 'src/dispatcher.ts': DISPATCHER })
    const upstream = { ...cand('T1-quota', { edit_targets: ['src/quota.ts'] }), spec_card: CARD } as unknown as PlanCheckTask
    const { seam_contract: _none, ...bare } = dispatcherCandidate(undefined).spec_card as Record<string, unknown>
    const viaDepends = { ...dispatcherCandidate(undefined), spec_card: bare } as unknown as PlanCheckTask
    const viaImport = { ...viaDepends, read_only_refs: [], depends_on: [] } as PlanCheckTask
    const ctx = { missionLiterals: [], importsOf: repoImportsOf(repo.root), waveOf: (id: string) => (id === 'T1-quota' ? 1 : 2) }
    for (const task of [viaDepends, viaImport]) {
      const seams = planCheck({ ...ctx, tasks: [upstream, task] }).filter(issue => issue.code === PLAN_CHECK_MISSING_SEAM)
      expect(seams).toHaveLength(1)
      expect(seams[0]?.message).toContain(`seam_contract ${SHAPE}`)
    }
  })
})

// FIX-LIVE-2b (judge minors on 315b3a7): each of these cost a planning turn out of 6.
describe('FIX-LIVE-2b · rule 2c states the spec_card enums and caps; a wrong-file seam is named; placeholders refused at measure', () => {
  const repo = () => repoWith({ 'src/quota.ts': QUOTA, 'src/quota.test.ts': "import { checkQuota } from './quota'\n", 'src/dispatcher.ts': DISPATCHER })

  it('M1. rule 2c lists the playbook enum from the schema constant, the data_shape rule and the why cap; prompt + tools < 6,000 tokens', () => {
    expect(SPEC_CARD_PLAYBOOKS).toEqual(['bugfix', 'feature', 'refactor', 'migration', 'devops'])
    expect(ORCHESTRATOR_SYSTEM_PROMPT).toContain(SPEC_CARD_PROMPT_FIELDS)
    expect(SPEC_CARD_PROMPT_FIELDS).toContain(`playbook (${SPEC_CARD_PLAYBOOKS.join('|')})`)
    expect(SPEC_CARD_PROMPT_FIELDS).toContain(`why (<= ${SPEC_CARD_WHY_MAX_CHARS} chars)`)
    expect(SPEC_CARD_PROMPT_FIELDS).toContain(`data_shape (required for ${SPEC_CARD_DATA_SHAPE_PLAYBOOKS.join(' and ')})`)
    expect(SPEC_CARD_DATA_SHAPE_PLAYBOOKS).toEqual(['feature', 'migration'])
    // The stated rules are the enforced rules: each listed playbook parses, wiring does not, and data_shape is enforced on exactly the listed ones.
    const seam = { upstream_files: ['src/quota.ts'], invariant: 'checkQuota returns QuotaResult' }
    for (const playbook of SPEC_CARD_PLAYBOOKS) {
      const card = { ...dispatcherCandidate(seam), spec_card: { ...CARD, playbook, seam_contract: seam } }
      if (SPEC_CARD_DATA_SHAPE_PLAYBOOKS.includes(playbook)) expect(refusalOf(card).details).toContain(`$.spec_card.data_shape: required on a ${playbook} playbook`)
      else expect(() => parseCandidate(card)).not.toThrow()
    }
    expect(() => parseCandidate({ ...dispatcherCandidate(seam), spec_card: { ...CARD, playbook: 'wiring', seam_contract: seam } })).toThrow()
    expect(refusalOf({ ...dispatcherCandidate(seam), spec_card: { ...CARD, why: 'x'.repeat(SPEC_CARD_WHY_MAX_CHARS + 1), seam_contract: seam } }).code).toBe('INVALID_MANIFEST')
    const tools = buildSessionTools({ request: { role: 'opus_orchestrator' } } as never)
    const schemas = tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: z.toJSONSchema(z.object(tool.inputSchema as never)) }))
    const tokens = Math.ceil((Buffer.byteLength(ORCHESTRATOR_SYSTEM_PROMPT) + Buffer.byteLength(JSON.stringify(schemas))) / 3)
    expect(tokens).toBeLessThan(6_000)
  })

  it('M2. a seam_contract naming the wrong file is told which upstream file its seam is (depends_on edge and import edge), not "has no seam_contract"', () => {
    const r = repo()
    const upstream = { ...cand('T1-quota', { edit_targets: ['src/quota.ts', 'src/quota.test.ts'] }), spec_card: CARD } as unknown as PlanCheckTask
    const wrong = (files: string[], over: Partial<PlanCheckTask> = {}) =>
      ({ ...dispatcherCandidate({ upstream_files: files, invariant: 'checkQuota returns QuotaResult' }), ...over }) as unknown as PlanCheckTask
    const ctx = { missionLiterals: [], importsOf: repoImportsOf(r.root), waveOf: (id: string) => (id === 'T1-quota' ? 1 : 2) }
    for (const task of [wrong(['src/dispatcher.ts']), wrong(['src/quota.test.ts']), wrong(['src/dispatcher.ts'], { read_only_refs: [], depends_on: [] })]) {
      const seams = planCheck({ ...ctx, tasks: [upstream, task] }).filter(issue => issue.code === PLAN_CHECK_MISSING_SEAM)
      expect(seams).toHaveLength(1)
      const message = seams[0]!.message
      const named = (task.spec_card!.seam_contract!.upstream_files)[0]!
      expect(message).toContain(`seam_contract.upstream_files names ${named}, but this task's seam with T1-quota is src/quota.ts`)
      expect(message).not.toContain('has no seam_contract')
      expect(message).toContain(SHAPE)
    }
    // With no seam_contract at all, the old message stays.
    const { seam_contract: _none, ...bare } = dispatcherCandidate(undefined).spec_card as Record<string, unknown>
    const none = planCheck({ ...ctx, tasks: [upstream, { ...dispatcherCandidate(undefined), spec_card: bare } as unknown as PlanCheckTask] })
    expect(none.map(issue => issue.message).join('\n')).toContain('has no seam_contract')
  })

  it('M3. the shape\'s placeholders are refused at measure_task; an invariant mentioning Promise<Result> is accepted', () => {
    const literal = refusalOf(dispatcherCandidate(JSON.parse(SHAPE)))
    expect(literal.code).toBe('INVALID_MANIFEST')
    expect(literal.details).toEqual(expect.arrayContaining([
      HINT,
      '$.spec_card.seam_contract.upstream_files[0]: "<repo path>" is the shape\'s placeholder: name the upstream task\'s source file this task relies on',
      '$.spec_card.seam_contract.invariant: "<one line>" is the shape\'s placeholder: state the upstream contract this task relies on',
    ]))
    expect(messageOf(literal)).toContain('placeholder')
    // Each alone is refused too.
    expect(refusalOf(dispatcherCandidate({ upstream_files: ['src/quota.ts'], invariant: '<one line>' })).details).toContain('$.spec_card.seam_contract.invariant: "<one line>" is the shape\'s placeholder: state the upstream contract this task relies on')
    expect(refusalOf(dispatcherCandidate({ upstream_files: ['<repo path>'], invariant: 'checkQuota returns QuotaResult' })).code).toBe('INVALID_MANIFEST')
    // Generics and other angle brackets are fine.
    for (const invariant of ['checkQuota returns Promise<Result>', 'load() resolves Map<string, QuotaResult>', 'a <b> c']) {
      expect(parseCandidate(dispatcherCandidate({ upstream_files: ['src/quota.ts'], invariant })).specCard?.seam_contract?.invariant).toBe(invariant)
    }
  })
})

describe('FIX-LIVE-2b · nit 4: the seam hint leads even when candidate-level errors come first', () => {
  it('three unknown top-level fields do not push the hint out of the clipped tool result', () => {
    const error = refusalOf({ ...dispatcherCandidate({ from_task: 'T1-quota' }), extra_a: 1, extra_b: 2, extra_c: 3 })
    expect((error.details as string[])[0]).toBe(HINT)
    expect(messageOf(error)).toContain(HINT)
  })
})
