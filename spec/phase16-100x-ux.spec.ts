// Phase 16 (v0.1.16 "100x verification"), the display half: the DONE wake-up never says "N/N
// outcomes proven" (it names the checks by verify-ledger tier, "verified" only when every pass is
// exhaustive / seam exhaustive / static_audit), the per-task mutants phrase, "bounded (not a
// proof)", the report's honest tier rows, the strict ProofSummaryFacts.checks validator, and the
// wake-up routing guidance. Pure functions only: no engine, no model, no network.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { validateSwarmEvent } from '../shared/schemas'
import type { BoardState, ProofCheckTally, ProofSummaryFacts, SwarmEvent } from '../shared/schemas'
import { ROUTING_POLICY, formatChecksHeadline, formatMutantsPhrase, formatProofsLine, formatWakePrompt, initialUiState } from '../shared/ui-state'
import type { SwarmUiState } from '../shared/ui-state'
import { renderRunReport } from '../supervisor/html-report'
import { emptyProofLedger } from '../supervisor/proof-ledger'
import type { ProofLedgerEntry } from '../supervisor/proof-ledger'

const AT = '2026-12-11T08:00:00Z'
const ROOT = join(__dirname, '..')

const tally = (extra: Partial<ProofCheckTally>): ProofCheckTally => ({ total: 0, passed: 0, exhaustive: 0, seam_exhaustive: 0, bounded: 0, sampled: 0, static_audit: 0, waived: 0, unverified: 0, ...extra })
const VERIFIED_CHECKS = tally({ total: 5, passed: 5, exhaustive: 3, seam_exhaustive: 1, static_audit: 1 })
const PASSED_CHECKS = tally({ total: 5, passed: 5, exhaustive: 2, bounded: 1, sampled: 1, static_audit: 1 })
const proofs = (extra: Partial<ProofSummaryFacts> = {}): ProofSummaryFacts => ({ verified: 1, total: 1, red: 0, killed: 1, mutants_tested: 1, waivers: 0, tags: [], tiers: { exhaustive: 0, bounded: 0, sampled: 1 }, ...extra })

function doneEvent(proof_summary?: ProofSummaryFacts): Extract<SwarmEvent, { type: 'DONE' }> {
  return {
    type: 'DONE',
    at: AT,
    mission_id: 'strings-truncate',
    staging_branch: 'swarm/strings-truncate',
    commits: ['c'.repeat(40), 'd'.repeat(40)],
    summary: '## Outcome matrix\n- OC-1: PASS - truncate exported',
    outcomes_proven: 5,
    outcomes_total: 5,
    ...(proof_summary === undefined ? {} : { proof_summary }),
  }
}
const doneState = (): SwarmUiState => ({ ...initialUiState(false), phase: 'DONE', missionId: 'strings-truncate', totalWaves: 2 })
/** The wake-up with its 74-column soft wraps joined back into sentences. */
const unwrapped = (text: string) => text.split('\n').join(' ')

// #128 (design §3.13): the headline, proofs and mutants lines are read into counts, tiers (in order)
// and which line each segment sits on. Every reader is strict: another shape reads as null.
const TIER = /^(\d+) (exhaustive|seam exhaustive|static_audit|bounded \(not a proof\)|sampled|unverified)$/
/** `3 exhaustive, 1 sampled` as ordered [tier, count] pairs, split on `, `; null on an unknown tier. */
function tiersOf(text: string): [string, number][] | null {
  const tiers = text.split(', ').map(part => TIER.exec(part))
  return tiers.some(tier => tier === null) ? null : tiers.map(tier => [tier?.[2] as string, Number(tier?.[1])])
}
/** `5/5 gate checks verified (tiers)` or `… passed (tiers · n waivers)`. */
function headlineOf(text: string): { passed: number; total: number; verdict: string; tiers: [string, number][]; waivers: [number, string] | null } | null {
  const m = /^(\d+)\/(\d+) gate checks (verified|passed) \((.+)\)$/.exec(text)
  if (m === null) return null
  const [inner, waiverPart, ...extra] = (m[4] as string).split(' · ')
  const tiers = tiersOf(inner as string)
  const waivers = waiverPart === undefined ? null : /^(\d+) (waivers?)$/.exec(waiverPart)
  if (tiers === null || (waiverPart !== undefined && waivers === null) || extra.length > 0) return null
  return { passed: Number(m[1]), total: Number(m[2]), verdict: m[3] as string, tiers, waivers: waiverPart === undefined ? null : [Number(waivers?.[1]), waivers?.[2] as string] }
}
/** The fallback headline `5/5 outcomes passed`. */
function outcomesOf(text: string): { outcomesPassed: number; total: number } | null {
  const m = /^(\d+)\/(\d+) outcomes passed$/.exec(text)
  return m === null ? null : { outcomesPassed: Number(m[1]), total: Number(m[2]) }
}
/** `Run: 2 waves, 2 commits.` at the start of a text. */
function runOf(text: string | undefined): { waves: number; commits: number; nouns: string[] } | null {
  const m = /^Run: (\d+) (waves?), (\d+) (commits?)\.(?: |$)/.exec(text ?? '')
  return m === null ? null : { waves: Number(m[1]), commits: Number(m[3]), nouns: [m[2], m[4]] as string[] }
}
/** The DONE sentence `Swarm finished <mission>: <headline>.`, optionally followed by its Run sentence. */
function doneOf(text: string | undefined): { mission: string; headline: unknown; run: ReturnType<typeof runOf> } | null {
  const m = /(?:^| )Swarm finished (\S+): (.+?)\.( Run: .*)?$/.exec(text ?? '')
  if (m === null) return null
  const headline = headlineOf(m[2] as string) ?? outcomesOf(m[2] as string)
  const run = m[3] === undefined ? null : runOf((m[3] as string).slice(1))
  return headline === null || (m[3] !== undefined && run === null) ? null : { mission: m[1] as string, headline, run }
}
type Segment = Record<string, unknown>
const SEGMENTS: [RegExp, (m: RegExpExecArray) => Segment | null][] = [
  [/^(\d+)\/(\d+) verified(?: \((.+)\))?$/, m => {
    const tiers = m[3] === undefined ? [] : tiersOf(m[3])
    return tiers === null ? null : { verified: Number(m[1]), of: Number(m[2]), tiers }
  }],
  [/^mutants (\d+)\/(\d+) killed(?: \((\d+)\/(\d+) sites\))?$/, m => ({ killed: Number(m[1]), tested: Number(m[2]), ...(m[3] === undefined ? {} : { sitesTested: Number(m[3]), sites: Number(m[4]) }) })],
  [/^mutants none tested$/, () => ({ mutants: 'none' })],
  [/^(\d+) gate repairs passed$/, m => ({ repairs: Number(m[1]) })],
  [/^waivers (\d+)$/, m => ({ waivers: Number(m[1]) })],
]
/** ` · `-separated segments, each read by the first form that matches; null when any is unknown. */
function segmentsOf(text: string): Segment[] | null {
  const out: Segment[] = []
  for (const part of text.split(' · ')) {
    const read = SEGMENTS.map(([form, of]) => {
      const m = form.exec(part)
      return m === null ? null : of(m)
    }).find(segment => segment !== null)
    if (read === undefined || read === null) return null
    out.push(read)
  }
  return out
}
/** The proofs text, line by line: each line's prefix (`Proofs` / `Proof gates`) and its segments. */
function proofLinesOf(text: string): { prefix: string; segments: Segment[] }[] | null {
  const lines = text.split('\n').map(line => {
    const m = /^(Proofs|Proof gates): (.+)$/.exec(line)
    const segments = m === null ? null : segmentsOf(m[2] as string)
    return segments === null || m === null ? null : { prefix: m[1] as string, segments }
  })
  return lines.some(line => line === null) ? null : (lines as { prefix: string; segments: Segment[] }[])
}
/** A validator error `$.path: <message>` as { path, kind, values }; null for another shape. */
function issueOf(error: string): Record<string, unknown> | null {
  const head = /^(\$\S*): (.*)$/.exec(error)
  if (head === null) return null
  const message = head[2] as string
  let m: RegExpExecArray | null
  if (message === 'unknown field') return { path: head[1], kind: 'unknown-field' }
  if (message === 'required field missing') return { path: head[1], kind: 'missing' }
  if ((m = /^(\d+) exceeds (\w+) (\d+)$/.exec(message)) !== null) return { path: head[1], kind: 'exceeds', value: Number(m[1]), limitField: m[2], limit: Number(m[3]) }
  return null
}

describe('the DONE wake-up names checks by tier, never "outcomes proven"', () => {
  it('every pass exhaustive / seam exhaustive / static_audit reads "verified", tiers in order', () => {
    const verified = { passed: 5, total: 5, verdict: 'verified', tiers: [['exhaustive', 3], ['seam exhaustive', 1], ['static_audit', 1]], waivers: null }
    expect(headlineOf(formatChecksHeadline(VERIFIED_CHECKS, 0))).toEqual(verified)
    const wake = formatWakePrompt(doneEvent(proofs({ checks: VERIFIED_CHECKS })), doneState(), 'n')
    expect(doneOf(unwrapped(wake))).toEqual({ mission: 'strings-truncate', headline: verified, run: { waves: 2, commits: 2, nouns: ['waves', 'commits'] } })
    expect(wake).not.toMatch(/outcomes proven/)
    for (const line of wake.split('\n')) expect(line.length, line).toBeLessThanOrEqual(98)
  })

  it('a bounded or sampled pass reads "passed" with the waiver count, bounded labelled "not a proof"', () => {
    const passedTiers = [['exhaustive', 2], ['bounded (not a proof)', 1], ['sampled', 1], ['static_audit', 1]]
    expect(headlineOf(formatChecksHeadline(PASSED_CHECKS, 0))).toEqual({ passed: 5, total: 5, verdict: 'passed', tiers: passedTiers, waivers: [0, 'waivers'] })
    expect(headlineOf(formatChecksHeadline(tally({ total: 3, passed: 3, sampled: 3 }), 1))).toEqual({ passed: 3, total: 3, verdict: 'passed', tiers: [['sampled', 3]], waivers: [1, 'waiver'] })
    // A failed check never reads "verified", even when the passes were all exhaustive.
    expect(headlineOf(formatChecksHeadline(tally({ total: 3, passed: 2, exhaustive: 2, unverified: 1 }), 0))).toEqual({ passed: 2, total: 3, verdict: 'passed', tiers: [['exhaustive', 2], ['unverified', 1]], waivers: [0, 'waivers'] })
    const wake = formatWakePrompt(doneEvent(proofs({ checks: PASSED_CHECKS, waivers: 2, tags: ['few-ops'] })), doneState(), 'n')
    expect(doneOf(unwrapped(wake))).toMatchObject({ mission: 'strings-truncate', headline: { passed: 5, total: 5, verdict: 'passed', tiers: passedTiers, waivers: [2, 'waivers'] } })
    expect(wake).not.toMatch(/checks verified|proven/)
    for (const line of wake.split('\n')) expect(line.length, line).toBeLessThanOrEqual(98)
  })

  it('with no checks tally the DONE line falls back to outcomes that passed', () => {
    const wake = formatWakePrompt(doneEvent(), doneState(), 'n')
    const lines = wake.split('\n')
    const at = lines.findIndex(line => doneOf(line) !== null)
    expect(doneOf(lines[at])).toEqual({ mission: 'strings-truncate', headline: { outcomesPassed: 5, total: 5 }, run: null })
    expect(runOf(lines[at + 1])).toEqual({ waves: 2, commits: 2, nouns: ['waves', 'commits'] })
    expect(wake).not.toMatch(/proven/)
  })
})

describe('the proofs line: per-task mutants and "bounded (not a proof)"', () => {
  it('mutants read killed/tested, then tested/sites, then gate repairs (outside the mutants phrase) only when > 0', () => {
    const mutants = { killed: 14, tested: 14, sitesTested: 14, sites: 18 }
    expect(segmentsOf(formatMutantsPhrase(14, 14, 18, 2))).toEqual([mutants, { repairs: 2 }])
    expect(segmentsOf(formatMutantsPhrase(14, 14, 18, 0))).toEqual([mutants])
    expect(segmentsOf(formatMutantsPhrase(0, 0, 18, 0))).toEqual([{ mutants: 'none' }])
    const line = formatProofsLine(proofs({ killed: 14, mutants_tested: 14, mutant_sites: 18, self_healed: 2 }))
    expect(proofLinesOf(line)).toEqual([
      { prefix: 'Proofs', segments: [{ verified: 1, of: 1, tiers: [['sampled', 1]] }] },
      { prefix: 'Proof gates', segments: [mutants, { repairs: 2 }, { waivers: 0 }] },
    ])
  })

  it('a mutants phrase too long to share the gates line stays whole; the waivers move below it', () => {
    const lines = formatProofsLine(proofs({ killed: 14, mutants_tested: 14, mutant_sites: 18, self_healed: 2, waivers: 1, tags: ['few-ops'] }), 74).split('\n')
    expect(lines).toEqual(['Proofs: 1/1 verified (1 sampled)', 'Proof gates: mutants 14/14 killed (14/18 sites) · 2 gate repairs passed', 'Waivers 1 (few-ops)'])
  })

  it('a bounded PR row is never just "bounded"', () => {
    const line = formatProofsLine(proofs({ verified: 2, total: 2, tiers: { exhaustive: 0, bounded: 1, sampled: 1 } }))
    expect(proofLinesOf(line)).toEqual([{ prefix: 'Proofs', segments: [{ verified: 2, of: 2, tiers: [['bounded (not a proof)', 1], ['sampled', 1]] }, { killed: 1, tested: 1 }, { waivers: 0 }] }])
  })
})

describe('ProofSummaryFacts: checks, mutant_sites and self_healed are strict and optional', () => {
  it('a DONE event carrying them validates; an old payload without them still does', () => {
    expect(validateSwarmEvent(doneEvent(proofs({ checks: PASSED_CHECKS, mutant_sites: 18, self_healed: 2 }))).ok).toBe(true)
    expect(validateSwarmEvent(doneEvent(proofs())).ok).toBe(true)
  })

  it('refuses an unknown or missing tier, a negative count, passed over total, and tested over sites', () => {
    const errorsOf = (summary: unknown) => {
      const result = validateSwarmEvent({ ...doneEvent(), proof_summary: summary })
      return result.ok ? [] : result.errors
    }
    expect(errorsOf(proofs({ checks: { ...PASSED_CHECKS, proven: 1 } as ProofCheckTally })).map(issueOf)).toContainEqual({ path: '$.proof_summary.checks.proven', kind: 'unknown-field' })
    const { seam_exhaustive: _, ...missing } = PASSED_CHECKS
    expect(errorsOf(proofs({ checks: missing as ProofCheckTally })).map(issueOf)).toContainEqual({ path: '$.proof_summary.checks.seam_exhaustive', kind: 'missing' })
    expect(errorsOf(proofs({ checks: { ...PASSED_CHECKS, sampled: -1 } })).join('\n')).toContain('$.proof_summary.checks.sampled')
    expect(errorsOf(proofs({ checks: { ...PASSED_CHECKS, passed: 6 } })).map(issueOf)).toContainEqual({ path: '$.proof_summary.checks.passed', kind: 'exceeds', value: 6, limitField: 'total', limit: 5 })
    expect(errorsOf(proofs({ self_healed: -1 })).join('\n')).toContain('$.proof_summary.self_healed')
    expect(errorsOf(proofs({ killed: 3, mutants_tested: 20, mutant_sites: 18 })).map(issueOf)).toContainEqual({ path: '$.proof_summary.mutants_tested', kind: 'exceeds', value: 20, limitField: 'mutant_sites', limit: 18 })
  })
})

describe('report.html tier rows and mutation line', () => {
  const anchor = {
    anchor_hash: 'a'.repeat(64),
    final_outcome_summary: 'truncate is exported',
    must_be_true: [{ id: 'OC-1', assertion: 'truncate is exported' }],
    must_not_break: [{ id: 'INV-1', invariant: 'slugify is unchanged' }],
    proof_contract: [
      { id: 'PR-1', type: 'automated_test', cmd: 'npm test', expected: 'exit 0' },
      { id: 'PR-2', type: 'automated_test', cmd: 'npm run e2e', expected: 'exit 0' },
      { id: 'PR-3', type: 'manual_check', cmd: 'look', expected: 'ok' },
    ],
  }
  const board = {
    mission: { mission_id: 'strings-truncate', goal: 'export truncate', outcome_anchor: anchor },
    outcome_anchor: anchor,
    status: 'DONE',
    updated_at: AT,
    total_waves: 1,
    base_commit: 'b'.repeat(40),
    base_branch: 'main',
    staging_branch: 'swarm/strings-truncate',
    waves: [],
    tasks: {},
    decisions: [],
    agent_ledger: [],
    deterministic_zero_token_steps: 0,
  } as unknown as BoardState
  const entry: ProofLedgerEntry = { proof_id: 'PR-1', command_sha256: 'e'.repeat(64), status: 'VERIFIED', covered_tree_or_files_hash: 'files:x', last_verified_wave: 1, exit_code: 0, duration_ms: 5, log_path: '.swarm/logs/PR-1.log', assurance_level: 'sampled' }
  const rowOf = (html: string, tier: string) => [...html.matchAll(/<tr><td>([^<]*)<\/td><td>([^<]*)<\/td><td>([^<]*)<\/td><td>([^<]*)<\/td><\/tr>/g)].find(match => match[1] === tier)

  it('bounded is a BFS that hit its bound (not a proof), sampled is tests with no BFS, and unverified rows are counted', () => {
    const ledger = { ...emptyProofLedger('strings-truncate', anchor.anchor_hash), entries: [entry] }
    const html = renderRunReport(board, [], ledger)
    // prose-pin-ok: a ban on the retired bounded label; it pins no text the report must keep.
    expect(html).not.toContain('state search cut short')
    // prose-pin-ok: the bounded tier's definition sentence is the report legend copy (supervisor/html-report.ts) that defines "not a proof" to the reader.
    expect(rowOf(html, 'Bounded (not a proof)')?.[4]).toBe('BFS hit its state or depth bound before finishing: not a proof; liveness undecided')
    expect(rowOf(html, 'Sampled')?.[4]).toContain('no BFS')
    expect(rowOf(html, 'Sampled')?.[4]).toContain('micro-mutation / red-on-base')
    // PR-2 never verified; PR-3 is a manual check, not counted.
    expect(rowOf(html, 'Unverified')?.slice(2, 4)).toEqual(['1', '-'])
  })

  it('the micro-mutation line is per task: killed/tested, tested/sites, gate repairs', () => {
    const ledger = emptyProofLedger('strings-truncate', anchor.anchor_hash)
    // The real ledger fields the engine writes: total_mutable_sites and gate_repairs_succeeded.
    ledger.mutation_summary = { ...ledger.mutation_summary, tasks_checked: 3, mutants_tested: 14, mutants_killed: 14, total_mutable_sites: 18 }
    ledger.gate_repairs_succeeded = 2
    const html = renderRunReport(board, [], ledger)
    const m = /micro-mutation: <b>(.+?)<\/b> over <b>(\d+)<\/b> task\(s\) · gate repairs passed: <b>(\d+)<\/b>/.exec(html)
    expect(m === null ? null : { mutants: segmentsOf(m[1] as string), tasks: Number(m[2]), repairs: Number(m[3]) }).toEqual({ mutants: [{ killed: 14, tested: 14, sitesTested: 14, sites: 18 }], tasks: 3, repairs: 2 })
  })
})

describe('wake-up guidance: exact tiers, the ledger status, no "proven" for samples', () => {
  it('ROUTING_POLICY tells Main Chat to cite tiers and verify/ledger.tsv, and to drop re-run disclaimers', () => {
    const bullet = ROUTING_POLICY.split('\n').find(line => line.includes('[cswarm wake-up]')) ?? ''
    for (const needle of ['exact check tiers', 'verify/ledger.tsv', 'Never call a sampled or bounded result "proven"', '"I didn\'t re-run tests"']) expect(bullet, needle).toContain(needle)
  })

  it('intent-triage section 4 says the same in under 60 lines', () => {
    const skill = readFileSync(join(ROOT, 'skills', 'intent-triage', 'SKILL.md'), 'utf8')
    expect(skill.split('\n').length).toBeLessThan(60)
    const section = skill.slice(skill.indexOf('## 4. When the swarm wakes you'))
    for (const needle of ['exact check tiers', 'verify/ledger.tsv', 'never call sampled or bounded "proven"', '"I didn\'t re-run tests"', 'Never tell the user workers cannot run tests']) expect(section, needle).toContain(needle)
  })
})
