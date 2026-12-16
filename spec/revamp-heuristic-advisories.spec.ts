// v0.2 E10.7 (#30, design §3.8 + D4): heuristic checks are advisories, not refusals.
//
// A heuristic guess (a hedge phrase, a literal lifted from unquoted ticket prose, a path-word
// one-way door) is shown to the planner or on the staged plan; only what the user wrote as a quoted
// literal, and the one-way checks that are proofs (ONE_WAY_NEEDS_CHECK), still refuse.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { SpecCard } from '../shared/schemas'
import { formatPreflightAdvisory, preflightAdvisories, preflightPlanOf, preflightText } from '../shared/preflight'
import { PROPOSAL_NOTES_MAX, PROPOSAL_REPLY_MAX_COLUMNS, formatProposalStaged } from '../shared/ui-state'
import { planCheck, planCheckAdvisories, planCheckTask } from '../supervisor/plan-check'
import type { PlanCheckTask } from '../supervisor/plan-check'
import { missionLiteralSetsOf, repoOneWaySignals } from '../supervisor/plan-prep'
import { preflightMission } from '../supervisor/preflight'
import { cleanupTemp, forbidNetwork, tempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const codesOf = (issues: readonly { code: string }[]) => issues.map(issue => issue.code)

const card = (over: Partial<SpecCard> = {}): SpecCard => ({
  why: 'Reports are served from the cache',
  playbook: 'feature',
  door_type: 'two_way',
  verbatim_literals: [],
  boundary_matrix: [],
  error_partition: ['otherwise: 500 INTERNAL'],
  ...over,
})

const taskOf = (over: Partial<PlanCheckTask> = {}): PlanCheckTask => ({ task_id: 'T1', contract: 'Serve reports from the cache', edit_targets: ['src/cache.ts'], read_only_refs: [], depends_on: [], ...over })

describe('hedged plans are staged with advisory notes (PREFLIGHT_HEDGED_PLAN)', () => {
  it('the audit hedge examples pass preflight; each is one advisory note', () => {
    const repo = tempRepo({ commit: false })
    repo.write('package.json', JSON.stringify({ name: 'app', scripts: { test: 'node --test' } }))
    repo.write('src/cache.ts', 'export const cache = new Map()\n')
    repo.commit('init')
    const checks = ['Serve stale data if the upstream is down', 'Return 429 if blocked by the rate limiter']
    const result = preflightMission(repo.root, { id: 'cache-hedges', goal: 'Cache upstream reports', files: ['src/cache.ts'], checks, verify: ['npm test'] })
    expect(result.ok, JSON.stringify(result.failures)).toBe(true)
    expect(codesOf(result.failures)).toEqual([])
    expect(result.summary.notes.map(note => note.split(':')[0])).toEqual(['Advisory PREFLIGHT_HEDGED_PLAN', 'Advisory PREFLIGHT_HEDGED_PLAN'])
    // Each note names the check it came from.
    expect(result.summary.notes.map(note => /checks\[(\d)\]/.exec(note)?.[1])).toEqual(['0', '1'])
    // The text gate the Mod runs before staging refuses none of them; the advisory list holds both.
    const plan = preflightPlanOf({ id: 'cache-hedges', goal: 'Cache upstream reports', files: ['src/cache.ts'], checks, verify: ['npm test'] })
    expect(preflightText(plan)).toEqual([])
    expect(codesOf(preflightAdvisories(plan))).toEqual(['PREFLIGHT_HEDGED_PLAN', 'PREFLIGHT_HEDGED_PLAN'])
  })
})

describe('advisory notes fit the propose_mission reply', () => {
  const preview = { missionId: 'cache-hedges', files: ['src/cache.ts'], checks: [], verify: ['npm test'], verificationDisabled: false }
  const hedgeNote = () => {
    const plan = preflightPlanOf({ id: 'cache-hedges', goal: 'Cache upstream reports', files: ['src/cache.ts'], checks: ['Serve stale data if the upstream is down'], verify: ['npm test'] })
    return preflightAdvisories(plan).map(formatPreflightAdvisory)[0] ?? ''
  }

  it('a real-length hedge advisory is word-wrapped: every line fits, and no word is lost', () => {
    const note = hedgeNote()
    expect(note.length).toBeGreaterThan(PROPOSAL_REPLY_MAX_COLUMNS)
    const lines = formatProposalStaged({ ...preview, notes: [note] }).split('\n')
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(PROPOSAL_REPLY_MAX_COLUMNS)
    // The note's lines (between the staged line and the review line) read back as the note.
    expect(lines.slice(1, -1).map(line => line.trim()).join(' ')).toBe(note)
  })

  it('at most PROPOSAL_NOTES_MAX notes are shown; the rest are counted', () => {
    const notes = Array.from({ length: PROPOSAL_NOTES_MAX + 2 }, (_, index) => `${hedgeNote()} ${index}`)
    const lines = formatProposalStaged({ ...preview, notes }).split('\n')
    expect(lines.filter(line => line.startsWith('Advisory '))).toHaveLength(PROPOSAL_NOTES_MAX)
    expect(lines.map(line => /^\+(\d+) more\b/.exec(line)?.[1]).filter(count => count !== undefined)).toEqual(['2'])
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(PROPOSAL_REPLY_MAX_COLUMNS)
  })
})

describe('literals: quoted ones are required, guessed ones are advisories', () => {
  const MISSION = { mission_id: 'redis-cache', goal: 'Cache reports in Redis', checks: ['Reports are stored under the `cache:reports` key'] }

  function redisRepo(): string {
    const repo = tempRepo({ commit: false })
    // The ticket prose (a planning context file) names the env var, unquoted.
    repo.write('.swarm/context/redis-cache-context.md', 'Ticket #12: read the connection string from REDIS_URL at boot.\n')
    repo.write('src/cache.ts', 'export const cache = new Map()\n')
    repo.commit('init')
    return repo.root
  }

  it('an env-var name from ticket prose is heuristic; the backticked literal is required', () => {
    const sets = missionLiteralSetsOf(redisRepo(), MISSION as never)
    expect(sets.required).toEqual(['cache:reports'])
    expect(sets.heuristic).toEqual(['REDIS_URL'])
    // Quoted in the mission's own fields as well: required, never also heuristic.
    const quoted = missionLiteralSetsOf(redisRepo(), { ...MISSION, goal: 'Cache reports in Redis via `REDIS_URL`' } as never)
    expect(quoted.required.sort()).toEqual(['REDIS_URL', 'cache:reports'])
    expect(quoted.heuristic).toEqual([])
  })

  it('a dropped heuristic literal is an advisory (PLAN_CHECK_DROPPED_HEURISTIC_LITERAL), not a refusal', () => {
    const sets = missionLiteralSetsOf(redisRepo(), MISSION as never)
    const keeps = taskOf({ contract: 'Store reports under the cache:reports key', spec_card: card({ verbatim_literals: ['cache:reports'] }) })
    const input = { tasks: [keeps], missionLiterals: sets.required, heuristicLiterals: sets.heuristic }
    expect(planCheck(input)).toEqual([])
    const advisories = planCheckAdvisories(input)
    expect(codesOf(advisories)).toEqual(['PLAN_CHECK_DROPPED_HEURISTIC_LITERAL'])
    expect(advisories[0]?.message).toContain('"REDIS_URL"')
    // Carried by a card: no advisory.
    const carries = taskOf({ contract: 'Store reports under the cache:reports key', spec_card: card({ verbatim_literals: ['cache:reports', 'REDIS_URL'] }) })
    expect(planCheckAdvisories({ ...input, tasks: [carries] })).toEqual([])
  })

  it('a dropped quoted literal still refuses (PLAN_CHECK_DROPPED_LITERAL)', () => {
    const sets = missionLiteralSetsOf(redisRepo(), MISSION as never)
    const drops = taskOf({ contract: 'Store reports under the reports key', spec_card: card({ verbatim_literals: ['REDIS_URL'] }) })
    const issues = planCheck({ tasks: [drops], missionLiterals: sets.required, heuristicLiterals: sets.heuristic })
    expect(codesOf(issues)).toEqual(['PLAN_CHECK_DROPPED_LITERAL'])
    expect(issues[0]?.message).toContain('"cache:reports"')
  })
})

describe('one-way door detection is an advisory (PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR)', () => {
  it('a two_way card on a money file passes plan-check and the SpawnGate subset, with one advisory; a one_way card with no proof still refuses', () => {
    const repo = tempRepo({ commit: false })
    repo.write('packages/ledger/escrow.js', 'export function settle(a) { return a }\n')
    repo.commit('init')
    const oneWaySignals = repoOneWaySignals(repo.root)
    const twoWay = taskOf({ contract: 'Settle the escrow hold', edit_targets: ['packages/ledger/escrow.js'], spec_card: card() })
    expect(planCheck({ tasks: [twoWay], missionLiterals: [], oneWaySignals })).toEqual([])
    expect(planCheckTask(twoWay, { oneWaySignals })).toEqual([])
    const advisories = planCheckAdvisories({ tasks: [twoWay], missionLiterals: [], oneWaySignals })
    expect(codesOf(advisories)).toEqual(['PLAN_CHECK_DOWNGRADED_ONE_WAY_DOOR'])
    expect(advisories[0]?.task_id).toBe('T1')
    // The proof rule is not a heuristic: a one_way card with a grep verify still refuses.
    const unproven = { ...twoWay, verify_cmd: 'grep -q settle packages/ledger/escrow.js', spec_card: card({ door_type: 'one_way' }) }
    expect(codesOf(planCheckTask(unproven, { oneWaySignals }))).toEqual(['PLAN_CHECK_ONE_WAY_NEEDS_CHECK'])
  })
})
