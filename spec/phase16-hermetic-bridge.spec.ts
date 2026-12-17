// v0.1.16 hermetic bridge: the `health-m26-grouped` production failure (525.9k tokens, 0 commits)
// reproduced link by link, offline: a $0 repo profile (gh account from CLAUDE.md), propose_mission's
// readiness gate and ticket hydration, the orchestrator's turn-1 report_plan_blocker and 6-turn cap,
// the plan-waves / SpawnGate self-containment audit, batched measure-task receipts, sibling
// fast-cancel with verified-sibling preservation, and the split-screen wake-up and pane geometry.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { formatPreflightRefusal, preflightAdvisories, preflightPlanOf, preflightText } from '../shared/preflight'
import { receiptSignedPayload } from '../shared/schemas'
import type { BudgetReceipt, SwarmEvent, TaskPacket } from '../shared/schemas'
import { auditTaskPacket, clipAtWord, outOfSandbox, ticketRefs } from '../shared/task-audit'
import {
  WAKE_PROSE_COLUMNS,
  WAKE_NEXT_STEP,
  WAKE_NEXT_STEP_FOLLOW_UP,
  WAKE_NEXT_STEP_SCOPE,
  WAKE_NEXT_STEP_TOOLCHAIN,
  WAKE_TABLE_MAX_COLUMNS,
  formatWakePrompt,
  hydrateFromBoard,
  initialUiState,
  paneAsciiFrame,
  paneHeaderLines,
  paneNoticeLines,
  reduceUiState,
  refitPaneLine,
} from '../shared/ui-state'
import type { SwarmUiState } from '../shared/ui-state'
import { taskPacketsPath } from '../supervisor/packet-store'
import { runGhRead } from '../supervisor/gh-read'
import type { GhExec } from '../supervisor/gh-read'
import { measureBatch } from '../supervisor/measure-task'
import { PLANNER_MAX_ATTEMPTS } from '../supervisor/planner/activity'
import { contextFileRel, documentedTickets, preflightAndHydrate } from '../supervisor/preflight'
import { buildOrchestratorPrompt, buildSonnetCoderPrompt, loadInjectedFiles } from '../supervisor/prompts'
import { discoverRepoProfile, ghUserOf } from '../supervisor/repo-profile'
import { REDACTED } from '../supervisor/scrub'
import { hmacSha256Hex, readReceiptKey } from '../supervisor/support'
import { PARTIAL_WAVE_MERGE_DECISION } from '../supervisor/swarm-engine'
import { SdkAgentTransport } from '../supervisor/transport'
import type { AgentTransportRequest, SdkQueryFn } from '../supervisor/transport'
import { CLI, SLOW, ScriptedTransport, anchorOf, cand, doneWorker, engineFor, missionOf, ofType, repoWith, runMission } from './engine-fixtures'
import type { Cand, Handler, Partial_ } from './engine-fixtures'
import { expectNames, fastestOf, tempRepo } from './helpers'
import { readBoard } from '../supervisor/board-store'

// ---------------------------------------------------------------------------------------------
// The production incident, as data

const M26_TICKETS = [3923, 3924, 3927, 3928, 3937, 3938, 3939]
/** What Main Chat staged for `G2-verdicts`: bare ticket numbers and host-only scripts. */
const m26Plan = (repo: string) => ({
  id: 'health-m26-grouped',
  goal: `G2-verdicts: fix health verdicts for ${M26_TICKETS.map(n => `#${n}`).join(', ')}`,
  files: ['src/index.ts'],
  checks: ['Each verdict ticket behaves as described on GitHub', 'Run scripts/dev-session.sh on mb-dev and confirm the probes are green'],
  verify: ['scripts/safe-merge --dry-run'],
  repo,
})

/** A fake `gh`/`git` for gh_read: tokens per account, a remote, and issues by number. */
function fakeGh(issues: Record<number, { title: string; body: string; state?: string; labels?: string[] }>, calls: string[][] = []): GhExec {
  return async (file, args) => {
    calls.push([file, ...args])
    if (file === 'git') return { code: 0, stdout: 'git@github.com:acme/mightybox.git\n', stderr: '' }
    if (args[0] === 'auth' && args[1] === 'token') return args[3] === 'TonyGarces' ? { code: 0, stdout: 'gho_faketokenvalue123\n', stderr: '' } : { code: 1, stdout: '', stderr: 'no account' }
    if (args[0] === 'issue' && args[1] === 'view') {
      const issue = issues[Number(args[2])]
      if (issue === undefined) return { code: 1, stdout: '', stderr: 'GraphQL: Could not resolve to an issue' }
      return { code: 0, stdout: JSON.stringify({ number: Number(args[2]), title: issue.title, state: issue.state ?? 'OPEN', labels: (issue.labels ?? []).map(name => ({ name })), body: issue.body }), stderr: '' }
    }
    return { code: 0, stdout: '[]', stderr: '' }
  }
}

const CLAUDE_MD = '# mightybox\n\nPRs target `development`.\n\nGitHub: always `export GH_TOKEN=$(gh auth token --user TonyGarces)` before gh.\n'

// #129 (design §3.13): refusals, context files, prompts and wake-ups are asserted by the fields they
// carry. Each reader is anchored and strict: a line of another shape reads as null, so the test fails.

/** The refusal headline `propose_mission refused: CODE, CODE (nothing was staged).` as its ordered codes. */
function refusalCodesOf(headline: string): string[] | null {
  const m = /^propose_mission refused: (PREFLIGHT_[A-Z_]+(?:, PREFLIGHT_[A-Z_]+)*) \(nothing was staged\)\.$/.exec(headline)
  return m === null ? null : (m[1] as string).split(', ')
}
/** An OUT_OF_SANDBOX detail `field[i] needs <hit>, which a worker's isolated worktree does not have: "<item>"`. */
function sandboxDetailOf(detail: string): { field: string; index: number; hit: string; item: string } | null {
  const m = /^(verify|checks)\[(\d+)\] needs (.+), which a worker's isolated worktree does not have: ("(?:[^"\\]|\\.)*")$/.exec(detail)
  return m === null ? null : { field: m[1] as string, index: Number(m[2]), hit: m[3] as string, item: JSON.parse(m[4] as string) as string }
}
/** An UNRESOLVED_TICKETS detail `#N could not be fetched (<why>) and spec_file has no heading for it`. */
function unresolvedTicketOf(detail: string): { ticket: number; why: string } | null {
  const m = /^#(\d+) could not be fetched \((.+)\) and spec_file has no heading for it$/.exec(detail)
  return m === null ? null : { ticket: Number(m[1]), why: m[2] as string }
}
/** A hydrated context file: `# Mission context: <id>`, a preamble, then `## <heading>` sections with their trimmed bodies. */
function contextOf(text: string): { id: string; sections: { heading: string; body: string }[] } | null {
  const lines = text.split('\n')
  const title = /^# Mission context: (\S+)$/.exec(lines[0] ?? '')
  if (title === null) return null
  const sections: { heading: string; body: string[] }[] = []
  for (const line of lines.slice(1)) {
    const heading = /^## (.+)$/.exec(line)
    if (heading !== null) sections.push({ heading: heading[1] as string, body: [] })
    else sections[sections.length - 1]?.body.push(line)
  }
  return { id: title[1] as string, sections: sections.map(section => ({ heading: section.heading, body: section.body.join('\n').trim() })) }
}
/** A fetched ticket heading `#N <title> (<state>[; label, label])`. */
function ticketHeadingOf(heading: string): { ticket: number; title: string; state: string; labels: string[] } | null {
  const m = /^#(\d+) (.+) \(([a-z]+)(?:; (.+))?\)$/.exec(heading)
  return m === null ? null : { ticket: Number(m[1]), title: m[2] as string, state: m[3] as string, labels: m[4] === undefined ? [] : m[4].split(', ') }
}
/** The plan-blocker question `<reason> Missing: a; b. No worker started. <next>` as its parts. */
function blockerQuestionOf(text: string): { reason: string; missing: string[]; next: string } | null {
  const m = /^(.+?) Missing: (.+)\. No worker started\. (.+)$/.exec(text)
  return m === null ? null : { reason: m[1] as string, missing: (m[2] as string).split('; '), next: m[3] as string }
}
/** A frozen survey tool's answer `TURN_FREEZE: turn t of max; <tool> is closed. ...`. */
function turnFreezeOf(text: string | undefined): { turn: number; max: number; tool: string } | null {
  const m = /^TURN_FREEZE: turn (\d+) of (\d+); (\w+) is closed\. /.exec(text ?? '')
  return m === null ? null : { turn: Number(m[1]), max: Number(m[2]), tool: m[3] as string }
}
/** A blocked worker's reason `WORKER_BLOCKER_<KIND>: <task>: <summary>`. */
function workerBlockerOf(reason: string): { kind: string; task: string; summary: string } | null {
  const m = /^WORKER_BLOCKER_([A-Z_]+): ([A-Za-z0-9-]+): (.+)$/s.exec(reason)
  return m === null ? null : { kind: m[1] as string, task: m[2] as string, summary: m[3] as string }
}
/** The stopped-staging sentence `Wave w (T) did not merge; n earlier commit(s) remain(s) on <branch> (<base> untouched).`. */
function stoppedStagingOf(line: string): { wave: number; task: string; ahead: number; noun: string; branch: string; base: string; state: string } | null {
  const m = /^Wave (\d+) \(([\w-]+)\) did not merge; (\d+) earlier (commits? remains?) on (\S+) \((\S+) (untouched|moved since launch)\)\.$/.exec(line)
  return m === null ? null : { wave: Number(m[1]), task: m[2] as string, ahead: Number(m[3]), noun: m[4] as string, branch: m[5] as string, base: m[6] as string, state: m[7] as string }
}
/** A Markdown table row `| a | b |` as its cells with their leading and trailing padding (each at least one space). */
function tableRowOf(line: string | undefined): { text: string; lead: number; trail: number }[] | null {
  const m = /^\|(.+)\|$/.exec(line ?? '')
  if (m === null) return null
  const cells = (m[1] as string).split('|').map(cell => /^( +)(\S(?:.*\S)?)( +)$/.exec(cell))
  return cells.some(cell => cell === null) ? null : cells.map(cell => ({ text: cell?.[2] as string, lead: (cell?.[1] as string).length, trail: (cell?.[3] as string).length }))
}
/** The `Whole run: 12.3k tok · in 1.2k · hit 3.4k · wr 0.5k · out 0.1k` line as its ` · ` fields. */
function wholeRunOf(line: string | undefined): { total: string; fields: [string, string][] } | null {
  const m = /^Whole run: ([\d.]+k) tok · (.+)$/.exec(line ?? '')
  if (m === null) return null
  const fields = (m[2] as string).split(' · ').map(part => /^([a-z]+) ([\d.]+k)$/.exec(part))
  return fields.some(field => field === null) ? null : { total: m[1] as string, fields: fields.map(field => [field?.[1] as string, field?.[2] as string]) }
}

// ---------------------------------------------------------------------------------------------
// 1. $0 repo profile

describe('1. $0 repo operational profile', () => {
  it('CLAUDE.md `gh auth token --user TonyGarces` becomes defaultGhUser; branch, env and scripts are inventoried in < 50 ms', () => {
    const repo = repoWith({ 'CLAUDE.md': CLAUDE_MD, 'package.json': JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .' } }), 'composer.json': JSON.stringify({ scripts: { analyse: 'phpstan' } }), 'scripts/safe-merge': '#!/bin/sh\n', 'phpunit.xml': '<phpunit/>', '.gitignore': '.env\n' })
    repo.git('branch', 'development')
    writeFileSync(join(repo.root, '.env'), 'APP_KEY=secret\n')
    // v0.1.18: the fastest of 3 calls: the budget is the scan's own cost, not a loaded machine's noise.
    const { value: profile, ms } = fastestOf(() => discoverRepoProfile(repo.root))
    expect(ms).toBeLessThan(50)
    expect(profile.defaultGhUser).toBe('TonyGarces')
    expect(profile.integrationBranch).toBe('development')
    expect(profile.untrackedEnvFiles).toEqual({ rootEnvUntracked: true, testEnvFiles: ['phpunit.xml'] })
    expect(profile.definedScripts).toEqual(['npm:test', 'npm:lint', 'composer:analyse', 'scripts/safe-merge'])
    expect(profile.sources).toEqual(['CLAUDE.md'])
  })

  it('accepts `gh_user: x` and refuses an invalid login; a repo without docs has no account', () => {
    expect(ghUserOf('gh_user: octo-cat')).toBe('octo-cat')
    expect(ghUserOf('gh auth token --user=-bad')).toBeUndefined()
    expect(discoverRepoProfile(repoWith().root).defaultGhUser).toBeUndefined()
  })

  it('gh_read with gh_user omitted uses the profile account (gh auth token --user TonyGarces)', async () => {
    const repo = repoWith({ 'CLAUDE.md': CLAUDE_MD })
    const calls: string[][] = []
    const out = await runGhRead({ repoRoot: repo.root, args: ['issue', 'view', '3923', '--json', 'title'], exec: fakeGh({ 3923: { title: 'Probe verdict', body: 'x' } }, calls) })
    expect(out.ok).toBe(true)
    expect(calls[0]).toEqual(['gh', 'auth', 'token', '--user', 'TonyGarces'])
    expect(out.ok && out.gh_user).toBe('TonyGarces')
    expect(JSON.stringify(out)).not.toContain('gho_faketokenvalue123')
  })
})

// ---------------------------------------------------------------------------------------------
// 2. propose_mission's readiness gate and ticket hydration

describe('2. the health-m26-grouped plan is refused at $0, before /approve', () => {
  it('7 bare tickets + scripts/safe-merge + scripts/dev-session.sh on mb-dev: BATCH_TOO_LARGE and OUT_OF_SANDBOX, 0 gh calls', async () => {
    const repo = repoWith({ 'CLAUDE.md': CLAUDE_MD, 'scripts/safe-merge': '#!/bin/sh\n', 'scripts/dev-session.sh': '#!/bin/sh\n' })
    const calls: string[][] = []
    const plan = m26Plan(repo.root)
    expect(preflightPlanOf(plan).tickets).toEqual(M26_TICKETS)
    const result = await preflightAndHydrate(repo.root, plan, {}, { exec: fakeGh({}, calls) })
    const codes = [...new Set(result.failures.map(failure => failure.code))]
    expect(result.ok).toBe(false)
    expect(codes).toEqual(expect.arrayContaining(['PREFLIGHT_BATCH_TOO_LARGE', 'PREFLIGHT_OUT_OF_SANDBOX']))
    expect(result.failures.find(failure => failure.code === 'PREFLIGHT_BATCH_TOO_LARGE')?.detail).toContain('7 tickets')
    expect(result.failures.filter(failure => failure.code === 'PREFLIGHT_OUT_OF_SANDBOX').map(failure => sandboxDetailOf(failure.detail))).toEqual([
      { field: 'verify', index: 0, hit: 'safe-merge', item: 'scripts/safe-merge --dry-run' },
      { field: 'checks', index: 1, hit: 'dev-session', item: `${plan.checks[1]?.slice(0, 57)}...` },
    ])
    expect(calls).toEqual([])
    expect(existsSync(join(repo.root, contextFileRel('health-m26-grouped')))).toBe(false)
    const refusal = formatPreflightRefusal(result.failures)
    expect(refusalCodesOf(refusal.headline.replace(/\n {2}/g, ' '))).toEqual(codes)
    for (const line of refusal.headline.split('\n')) expect(line.length).toBeLessThanOrEqual(88)
    expect(refusal.details.some(line => line.startsWith('Next (PREFLIGHT_OUT_OF_SANDBOX):'))).toBe(true)
    // Each bullet is pre-wrapped at word boundaries: no host transcript cuts "ha / ve" mid-word.
    for (const detail of refusal.details) for (const line of detail.split('\n')) expect(`- ${line}`.length, line).toBeLessThanOrEqual(88)
    expect(refusal.details.join(' ').replace(/\n {2}/g, ' ')).toContain('which a worker')
  })

  it('a ticket gh cannot fetch and spec_file does not document is PREFLIGHT_UNRESOLVED_TICKETS', async () => {
    const repo = repoWith({ 'CLAUDE.md': CLAUDE_MD })
    const plan = { id: 'g2-verdicts', goal: 'Fix verdict rendering for #3923 and #3924', files: ['src/index.ts'], checks: ['Verdict text matches the ticket'], verify: ['true'] }
    const result = await preflightAndHydrate(repo.root, plan, {}, { exec: fakeGh({ 3923: { title: 'Verdict', body: 'b' } }) })
    expect(result.ok).toBe(false)
    expect(result.failures.map(failure => failure.code)).toEqual(['PREFLIGHT_UNRESOLVED_TICKETS'])
    expect(unresolvedTicketOf(result.failures[0]?.detail ?? '')).toMatchObject({ ticket: 3924 })
  })

  it('fetched tickets are scrubbed and written to .swarm/context/<id>-context.md; a spec_file heading documents a ticket without a fetch', async () => {
    const badge = 'src/index.ts: renderBadge(verdict) returns "warn" for degraded probes.'
    const repo = repoWith({ 'CLAUDE.md': CLAUDE_MD, '.swarm/specs/g2.md': `# G2 spec\n\n## #3924 Admin verdict badge\n\n${badge}\n` })
    const calls: string[][] = []
    const plan = { id: 'g2-verdicts', goal: 'Fix verdict rendering for #3923 and #3924', files: ['src/index.ts'], checks: ['Verdict text matches the ticket'], verify: ['true'] }
    const body = 'In src/index.ts verdictOf() must return "fail" when 2+ probes time out. token=ghp_abcdefghijklmnopqrstuvwxyz0123456789'
    const exec = fakeGh({ 3923: { title: 'Probe verdict is wrong', body, labels: ['bug'] } }, calls)
    const result = await preflightAndHydrate(repo.root, plan, { spec_file: '.swarm/specs/g2.md', tickets: [3923] }, { exec })
    expect(result.ok, JSON.stringify(result.failures)).toBe(true)
    expect(documentedTickets(readFileSync(join(repo.root, '.swarm/specs/g2.md'), 'utf8'))).toEqual(new Set([3924]))
    expect(calls.filter(call => call[1] === 'issue').map(call => call[3])).toEqual(['3923'])
    const context = readFileSync(join(repo.root, contextFileRel('g2-verdicts')), 'utf8')
    const parsed = contextOf(context)
    expect(parsed?.id).toBe('g2-verdicts')
    // The spec file is copied whole (its own `## #3924` heading included), then each fetched ticket, scrubbed.
    expect(parsed?.sections.map(section => section.heading)).toEqual(['spec_file: .swarm/specs/g2.md', '#3924 Admin verdict badge', '#3923 Probe verdict is wrong (open; bug)'])
    expect(ticketHeadingOf(parsed?.sections[2]?.heading ?? '')).toEqual({ ticket: 3923, title: 'Probe verdict is wrong', state: 'open', labels: ['bug'] })
    expect(parsed?.sections.map(section => section.body)).toEqual(['# G2 spec', badge, body.replace('ghp_abcdefghijklmnopqrstuvwxyz0123456789', REDACTED)])
    expect(context).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
    expect(result.summary.context).toEqual({ path: '.swarm/context/g2-verdicts-context.md', tickets: [3923, 3924], bytes: expect.any(Number) })
  })

  it('out-of-sandbox checks and unprobed E2E verify are refused; hedged phrases are advisories (v0.2 #30); plain words are neither', () => {
    const base = { goal: 'Add CSV export', files: ['src/a.ts'], checks: ['CSV opens'], verify: ['npm test'], guards: [] as string[], openQuestions: [] as string[], tickets: [] as number[] }
    const codes = (patch: Partial<typeof base> & { envVerified?: string }) => [...new Set(preflightText({ ...base, ...patch }).map(failure => failure.code))]
    expect(codes({})).toEqual([])
    const advisories = (patch: Partial<typeof base>) => [...new Set(preflightAdvisories({ ...base, ...patch }).map(failure => failure.code))]
    expect(advisories({})).toEqual([])
    for (const hedge of ['Use src/a.ts as a starting point and touch more files if needed', 'If Docker is unavailable, mark as unvalidated']) {
      expect(codes({ checks: [hedge] }), hedge).toEqual([])
      expect(advisories({ checks: [hedge] }), hedge).toEqual(['PREFLIGHT_HEDGED_PLAN'])
    }
    expect(codes({ checks: ['gh pr create opens the PR'] })).toEqual(['PREFLIGHT_OUT_OF_SANDBOX'])
    expect(codes({ verify: ['ssh mb-dev tail -n 50 storage/logs/laravel.log'] })).toEqual(['PREFLIGHT_OUT_OF_SANDBOX'])
    expect(codes({ verify: ['npm run dev'] })).toEqual(['PREFLIGHT_OUT_OF_SANDBOX'])
    expect(codes({ verify: ['npx playwright test'] })).toEqual(['PREFLIGHT_VERIFY_INVALID'])
    expect(codes({ verify: ['npx playwright test'], envVerified: 'Probed: docker compose up, :3000 answers 200' })).toEqual([])
    expect(codes({ tickets: [1, 2, 3, 4, 5, 6] })).toEqual(['PREFLIGHT_BATCH_TOO_LARGE'])
  })

  it('supervisor-cli validate-mission refuses the m26 plan on every staging form (--stdin, with or without --preflight-json) and stages nothing; a person\'s --mission file skips the gate', { timeout: 30_000 }, () => {
    const repo = repoWith({ 'scripts/safe-merge': '#!/bin/sh\n' })
    const packet = missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'scripts/safe-merge --dry-run' }]), { mission_id: 'health-m26-grouped', goal: 'G2-verdicts: fix #3923, #3924, #3927, #3928, #3937, #3938, #3939', scope: ['src/index.ts'] })
    const run = (extra: string[], form: string[] = ['--stdin']) => {
      try {
        return { code: 0, json: JSON.parse(execFileSync('node', [CLI, 'validate-mission', '--repo', repo.root, ...form, ...extra], { input: JSON.stringify(packet), encoding: 'utf8' }).trim().split('\n').pop() as string) }
      } catch (error) {
        const e = error as { status: number; stdout: string }
        return { code: e.status, json: JSON.parse(e.stdout.trim().split('\n').pop() as string) }
      }
    }
    const gated = run(['--preflight-json', '{}'])
    expect(gated.code).toBe(1)
    expect(gated.json.codes).toEqual(expect.arrayContaining(['PREFLIGHT_BATCH_TOO_LARGE', 'PREFLIGHT_OUT_OF_SANDBOX']))
    const bare = run([])
    expect(bare.code).toBe(1)
    expect(bare.json.codes).toEqual(gated.json.codes)
    expect(existsSync(join(repo.root, '.swarm', 'proposed-mission.json'))).toBe(false)
    // Mode A: a person's own mission file is validated structurally only, and nothing is staged.
    const file = join(repo.root, '..', `m26-${Date.now()}.json`)
    writeFileSync(file, JSON.stringify(packet))
    const modeA = run([], ['--mission', file])
    expect(modeA.json.ok).toBe(true)
    expect(modeA.json.codes).toBeUndefined()
    expect(existsSync(join(repo.root, '.swarm', 'proposed-mission.json'))).toBe(false)
  })
})

describe('2b. the CLI hydrates tickets when it stages', () => {
  it('validate-mission --stdin with tickets + spec_file stages the plan and writes .swarm/context/<id>-context.md (0 gh calls: the spec documents the ticket)', () => {
    const spec = 'src/index.ts: badgeOf(verdict) returns "warn" for degraded probes.'
    const repo = repoWith({ '.swarm-specs/g2.md': `# G2\n\n## #12 Verdict badge\n\n${spec}\n` })
    const packet = missionOf(anchorOf(['OC-1'], []), { mission_id: 'g2-badge', goal: 'Fix the verdict badge for #12', scope: ['src/index.ts'] })
    const out = JSON.parse(
      execFileSync('node', [CLI, 'validate-mission', '--repo', repo.root, '--stdin', '--preflight-json', JSON.stringify({ tickets: [12], spec_file: '.swarm-specs/g2.md' })], { input: JSON.stringify(packet), encoding: 'utf8' }).trim().split('\n').pop() as string,
    )
    expect(out.ok, JSON.stringify(out)).toBe(true)
    expect(out.preflight.context).toEqual({ path: '.swarm/context/g2-badge-context.md', tickets: [12], bytes: expect.any(Number) })
    const context = readFileSync(join(repo.root, '.swarm', 'context', 'g2-badge-context.md'), 'utf8')
    expect(contextOf(context)).toEqual({ id: 'g2-badge', sections: [{ heading: 'spec_file: .swarm-specs/g2.md', body: '# G2' }, { heading: '#12 Verdict badge', body: spec }] })
    expect(existsSync(join(repo.root, '.swarm', 'proposed-mission.json'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------
// 3. The post-orchestrator self-containment audit

describe('3. plan-waves and the SpawnGate refuse packets workers cannot carry out', () => {
  it('auditTaskPacket: gh/ssh/safe-merge/dev-session/git push and remote URLs are out of sandbox; bare #NNNN refs need >= 80 chars of behavior', () => {
    const audit = (contract: string, verify_cmd = 'npm test') => auditTaskPacket({ task_id: 'T1', contract, verify_cmd }).map(issue => issue.code)
    expect(audit('Implement #3923 #3924')).toEqual(['TASK_PACKET_UNEXPANDED_TICKET_REF'])
    expect(audit('Fix #3923: in src/health/verdict.ts make verdictOf(probes) return "fail" when two or more probes time out, "warn" for one, else "pass".')).toEqual([])
    expect(audit('Read the ticket with gh issue view 3923 then fix it')).toEqual(['TASK_PACKET_OUT_OF_SANDBOX'])
    expect(audit('Make verdictOf pure', 'scripts/safe-merge --check')).toEqual(['TASK_PACKET_OUT_OF_SANDBOX'])
    expect(audit('Make verdictOf pure', 'curl https://mb-dev.example.com/health')).toEqual(['TASK_PACKET_OUT_OF_SANDBOX'])
    expect(audit('Make verdictOf pure', 'curl http://localhost:3000/health')).toEqual([])
    expect(outOfSandbox('bash scripts/dev-session.sh')).toBe('dev-session')
    expect(ticketRefs('see https://github.com/acme/mb/issues/3923, GH-12 and #3924; not a&#39;')).toEqual([12, 3923, 3924])
    // The boundary: 79 chars of behavior beyond the reference is refused, 80 is enough.
    expect(audit(`#3923 ${'x'.repeat(79)}`)).toEqual(['TASK_PACKET_UNEXPANDED_TICKET_REF'])
    expect(audit(`#3923 ${'x'.repeat(80)}`)).toEqual([])
  })

  it('/swarm path: an orchestrator that hands bare ticket refs to plan_waves is refused (TASK_PACKET_UNEXPANDED_TICKET_REF); 0 workers start', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const errors: string[] = []
    const orchestrator: Handler = async request => {
      const tools = request.orchestrator as NonNullable<AgentTransportRequest['orchestrator']>
      const c = cand('G2', { contract: 'Fix #3923 #3924 #3927', produces_proofs: ['PR-1'] })
      const measured = (await tools.measureTask({ ...c })) as { receipt_hash: string }
      await tools.planWaves([{ ...c, receipt_hash: measured.receipt_hash }]).catch((error: Error & { code?: string }) => errors.push(`${error.code}: ${error.message}`))
      return { packet: { status: 'BLOCKED', reason: 'plan refused' } }
    }
    const transport = new ScriptedTransport({ orchestrator })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    // #232: each planning attempt is refused the same way; K refused attempts end NEEDS_USER PLAN_NEEDS_USER.
    expect(errors.map(error => error.split(':')[0])).toEqual(Array.from({ length: PLANNER_MAX_ATTEMPTS }, () => 'TASK_PACKET_UNEXPANDED_TICKET_REF'))
    expect(transport.calls.filter(call => call.role === 'sonnet_coder')).toEqual([])
    expect([run.result.status, run.result.reason?.split(':')[0]]).toEqual(['NEEDS_USER', 'PLAN_NEEDS_USER'])
  })

  it('a packet edited after planning to send the worker to gh is refused before any worker runs (P0-2 F1: the engine\'s boundary verifies the receipt first, so MANIFEST_RECEIPT_MISMATCH now fires before the sandbox audit)', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const orchestrator: Handler = async request => {
      const tools = request.orchestrator as NonNullable<AgentTransportRequest['orchestrator']>
      const c = cand('T1', { produces_proofs: ['PR-1'] })
      const measured = (await tools.measureTask({ ...c })) as { receipt_hash: string }
      await tools.planWaves([{ ...c, receipt_hash: measured.receipt_hash }])
      const file = taskPacketsPath(repo.root)
      const packets = JSON.parse(readFileSync(file, 'utf8')) as { packets: TaskPacket[] }
      for (const packet of packets.packets) packet.contract = `${packet.contract}; first run gh issue view 3923 for the details`
      writeFileSync(file, JSON.stringify(packets))
      return { packet: { status: 'PLANNED', total_waves: 1, task_ids: ['T1'] }, planned: true }
    }
    const transport = new ScriptedTransport({ orchestrator })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), transport)
    expect(run.result.reason).toMatch(/^MANIFEST_RECEIPT_MISMATCH: T1/)
    expect(transport.calls.filter(call => call.role === 'sonnet_coder')).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------
// 4. Bounded planning: batch measure, report_plan_blocker, 6 turns

type FakeTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }
type Step = { turn: true } | { call: string; args: Record<string, unknown> }

/**
 * A scripted model behind the real SdkAgentTransport: `{ turn: true }` opens a new assistant
 * request (the breaker counts it), `{ call }` runs a registered cswarm tool through its real handler.
 */
function scriptedSdk(steps: Step[], final = '{"status":"BLOCKED","reason":"see report_plan_blocker"}') {
  let tools: FakeTool[] = []
  const answers: { name: string; text: string; isError: boolean }[] = []
  const factory = (_name: string, list: unknown[]) => {
    tools = list as FakeTool[]
    return { type: 'sdk', name: 'cswarm-tools', instance: {} } as never
  }
  const query = ((args: { prompt: AsyncIterable<unknown> }) =>
    (async function* () {
      await args.prompt[Symbol.asyncIterator]().next()
      let id = 0
      for (const step of steps) {
        if ('turn' in step) {
          id += 1
          yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: `msg_${id}`, usage: { input_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } } }
          continue
        }
        const tool = tools.find(item => item.name === step.call)
        if (tool === undefined) {
          answers.push({ name: step.call, text: 'NOT_REGISTERED', isError: true })
          continue
        }
        const out = await tool.handler(step.args, {})
        answers.push({ name: step.call, text: out.content.map(part => part.text).join(''), isError: out.isError === true })
      }
      await new Promise(resolve => setImmediate(resolve))
      yield { type: 'result', subtype: 'success', is_error: false, result: final, modelUsage: {} }
    })()) as unknown as SdkQueryFn
  return { query, factory, answers, names: () => tools.map(tool => tool.name) }
}

const PLAN_BLOCKER_ARGS = { code: 'MISSING_TICKET_SPEC', reason: 'Tickets #3923-#3939 are not in <MISSION_CONTEXT>; workers cannot read GitHub.', missing_items: ['#3923 body', '#3924 body'] }

describe('4. bounded orchestrator planning', () => {
  it('measure-task --batch issues 4 valid HMAC-signed ADMIT receipts in one call', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 1\n', 'src/c.ts': 'export const c = 1\n', 'src/d.ts': 'export const d = 1\n' })
    const manifests = ['a', 'b', 'c', 'd'].map(name => ({ tier: 'sonnet', read_only_refs: [], edit_targets: [`src/${name}.ts`], contract: `Export a typed helper from src/${name}.ts`, verify_cmd: 'npm test' }))
    const results = await measureBatch({ manifests, repo: repo.root, offlineFallback: true })
    expect(results).toHaveLength(4)
    const key = readReceiptKey(repo.root)
    for (const item of results) {
      expect(item.ok).toBe(true)
      const receipt = (item as { ok: true; result: BudgetReceipt }).result
      expect(receipt.verdict).toBe('ADMIT')
      expect(hmacSha256Hex(key, receiptSignedPayload(receipt))).toBe(receipt.receipt_hash)
      expect(existsSync(join(repo.root, '.swarm', 'receipts', `${receipt.receipt_hash}.json`))).toBe(true)
    }
    const bad = await measureBatch({ manifests: [manifests[0], { tier: 'nope' }], repo: repo.root, offlineFallback: true })
    expect(bad.map(item => item.ok)).toEqual([true, false])
  })

  it('the CLI: --batch answers every receipt in one invocation; --manifest is unchanged', () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 1\n' })
    const file = join(repo.root, '..', `batch-${Date.now()}.json`)
    writeFileSync(file, JSON.stringify([0, 1].map(i => ({ tier: 'sonnet', read_only_refs: [], edit_targets: [`src/${'ab'[i]}.ts`], contract: 'Export a typed helper function', verify_cmd: 'npm test' }))))
    const out = JSON.parse(execFileSync('node', [join(CLI, '..', 'measure-task.mjs'), '--batch', file, '--repo', repo.root, '--offline-fallback'], { encoding: 'utf8' }).trim())
    expect(out).toMatchObject({ ok: true, count: 2, admitted: 2 })
    const one = join(repo.root, '..', `one-${Date.now()}.json`)
    writeFileSync(one, JSON.stringify({ tier: 'sonnet', read_only_refs: [], edit_targets: ['src/a.ts'], contract: 'Export a typed helper function', verify_cmd: 'npm test' }))
    expect(JSON.parse(execFileSync('node', [join(CLI, '..', 'measure-task.mjs'), '--manifest', one, '--repo', repo.root, '--offline-fallback'], { encoding: 'utf8' }).trim())).toMatchObject({ ok: true, verdict: 'ADMIT' })
  })

  it('/swarm path, real transport: a turn-1 report_plan_blocker ends the run NEEDS_USER with 0 workers; maxTurns 8; the hydrated context is in the prompt', { timeout: SLOW }, async () => {
    const repo = repoWith()
    writeFileSync(join(repo.root, '.gitignore'), '.swarm/\n')
    repo.commit('ignore swarm')
    execFileSync('mkdir', ['-p', join(repo.root, '.swarm', 'context')])
    writeFileSync(join(repo.root, '.swarm', 'context', 'csv-export-context.md'), '# Mission context\n\n## #3923 Probe verdict\n\nverdictOf() returns fail on 2 timeouts.\n')
    const sdk = scriptedSdk([{ turn: true }, { call: 'report_plan_blocker', args: PLAN_BLOCKER_ARGS }])
    const seen: { maxTurns?: number; userMessage: string; role: string }[] = []
    const real = new SdkAgentTransport({ sdkQueryFn: sdk.query, mcpServerFactory: sdk.factory })
    const transport = { runAgent: (request: AgentTransportRequest) => (seen.push({ maxTurns: request.maxTurns, userMessage: request.prompt.userMessage, role: request.role }), real.runAgent(request)) }
    const events: SwarmEvent[] = []
    const result = await engineFor(repo, transport, events).runMission(missionOf(anchorOf(['OC-1'], []), { goal: 'G2-verdicts: fix #3923 and #3924' }))
    expect(sdk.answers).toEqual([{ name: 'report_plan_blocker', text: expect.stringMatching(/^PLAN_BLOCKER_RECORDED/), isError: false }])
    expect(result.status).toBe('NEEDS_USER')
    expect(seen.map(call => call.role)).toEqual(['opus_orchestrator'])
    expect(seen[0]?.maxTurns).toBe(8)
    const block = /<MISSION_CONTEXT>\n([\s\S]*?)\n<\/MISSION_CONTEXT>/.exec(seen[0]?.userMessage ?? '')?.[1]
    expect(block).toBe(readFileSync(join(repo.root, '.swarm', 'context', 'csv-export-context.md'), 'utf8').trim())
    const needs = ofType(events, 'NEEDS_USER')
    expect(needs).toHaveLength(1)
    expect(blockerQuestionOf(needs[0]?.question ?? '')).toMatchObject({ reason: PLAN_BLOCKER_ARGS.reason, missing: ['#3923 body', '#3924 body'] })
    expect(ofType(events, 'BLOCKED')).toEqual([])
    expect(readBoard(repo.root).escalation?.reason).toMatch(/^PLAN_BLOCKER_MISSING_TICKET_SPEC: /)
  })

  it('real transport: survey tools answer TURN_FREEZE from turn 7; measure_task (batched), submit_plan and report_plan_blocker still answer', async () => {
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 1\n' })
    const measured: Record<string, unknown>[] = []
    const steps: Step[] = [{ turn: true }, { call: 'read_slice', args: { path: 'src/a.ts' } }]
    for (let turn = 2; turn <= 7; turn++) steps.push({ turn: true })
    steps.push(
      { call: 'read_slice', args: { path: 'src/a.ts' } },
      { call: 'grep_repo', args: { pattern: 'const' } },
      { call: 'measure_task', args: { candidates: [cand('T1', { edit_targets: ['src/a.ts'] }), cand('T2', { edit_targets: ['src/b.ts'] })] } },
      { call: 'report_plan_blocker', args: { ...PLAN_BLOCKER_ARGS, code: 'NOT_A_CODE' } },
      { call: 'report_plan_blocker', args: PLAN_BLOCKER_ARGS },
    )
    const sdk = scriptedSdk(steps)
    const anchor = anchorOf(['OC-1'], [])
    const prompt = buildOrchestratorPrompt({ mission: missionOf(anchor), anchor, base_commit: repo.git('rev-parse', 'HEAD'), staging_head: repo.git('rev-parse', 'HEAD'), mode: { kind: 'INITIAL' } })
    const result = await new SdkAgentTransport({ sdkQueryFn: sdk.query, mcpServerFactory: sdk.factory }).runAgent({
      role: 'opus_orchestrator', agentRunId: 'orch-w1', ledgerRole: 'orchestrator', missionId: 'csv-export', wave: 0, taskTitle: 'Plan mission waves', prompt, repoRoot: repo.root, cwd: repo.root, maxTurns: 8,
      orchestrator: { measureTask: async candidate => (measured.push(candidate), { verdict: 'ADMIT', receipt_hash: `r-${String(candidate.task_id)}` }), planWaves: async () => ({ ok: true }) },
    })
    const [early, frozenRead, frozenGrep, batch, badCode, blocker] = sdk.answers
    expect(early?.isError).toBe(false)
    expect(early?.text).toContain('export const a = 1')
    expect(frozenRead?.isError).toBe(true)
    expect(turnFreezeOf(frozenRead?.text)).toEqual({ turn: 7, max: 8, tool: 'read_slice' })
    expect(frozenGrep?.isError).toBe(true)
    expect(turnFreezeOf(frozenGrep?.text)).toEqual({ turn: 7, max: 8, tool: 'grep_repo' })
    expect(batch?.isError).toBe(false)
    expect(measured.map(item => item.task_id)).toEqual(['T1', 'T2'])
    expect(batch?.text).toMatch(/T1: [\s\S]*T2: /)
    expect(badCode?.isError).toBe(true)
    expect(blocker?.isError).toBe(false)
    expect(result.outcome).toBe('FAILED')
    expect(result.planBlocker).toEqual({ code: 'MISSING_TICKET_SPEC', reason: PLAN_BLOCKER_ARGS.reason, missing_items: ['#3923 body', '#3924 body'] })
  })

  it('a worker never gets report_plan_blocker; the context block sits before STAGING_HEAD (cacheable)', async () => {
    const sdk = scriptedSdk([{ call: 'report_plan_blocker', args: PLAN_BLOCKER_ARGS }], '{"status":"DONE","files_changed":[],"verify":{"cmd":"true","exit_code":0,"passed":true,"summary":"ok"},"notes":"n"}')
    const repo = repoWith({ 'src/a.ts': 'export const a = 1\n' })
    const task = { task_id: 'T1', title: 'x', worker_id: 'w1-T1', worktree: '.swarm/wt/w1-T1', tier: 'sonnet', read_only_refs: [], edit_targets: ['src/a.ts'], contract: 'Quote CSV fields', verify_cmd: 'true', depends_on: [], satisfies_outcomes: ['OC-1'], produces_proofs: [], receipt_hash: 'r'.repeat(64) } as unknown as TaskPacket
    const anchor = anchorOf(['OC-1'], [])
    await new SdkAgentTransport({ sdkQueryFn: sdk.query, mcpServerFactory: sdk.factory }).runAgent({
      role: 'sonnet_coder', agentRunId: 'w1-T1', ledgerRole: 'worker', missionId: 'csv-export', wave: 1, taskId: 'T1', taskTitle: 'x', prompt: buildSonnetCoderPrompt({ mission: missionOf(anchor), task, files: loadInjectedFiles(repo.root, repo.git('rev-parse', 'HEAD'), task) }), repoRoot: repo.root, cwd: repo.root, task, preInjected: ['src/a.ts'], maxTurns: 8,
    })
    expect(sdk.names()).not.toContain('report_plan_blocker')
    expect(sdk.answers).toEqual([{ name: 'report_plan_blocker', text: 'NOT_REGISTERED', isError: true }])
    const prompt = buildOrchestratorPrompt({ mission: missionOf(anchor), anchor, base_commit: 'a'.repeat(40), staging_head: 'b'.repeat(40), mode: { kind: 'INITIAL' }, context: 'ticket body' })
    expect(prompt.userMessage.indexOf('<MISSION_CONTEXT>')).toBeGreaterThan(-1)
    expect(prompt.userMessage.indexOf('<MISSION_CONTEXT>')).toBeLessThan(prompt.userMessage.indexOf('STAGING_HEAD'))
    expect(buildOrchestratorPrompt({ mission: missionOf(anchor), anchor, base_commit: 'a'.repeat(40), staging_head: 'b'.repeat(40), mode: { kind: 'INITIAL' } }).userMessage).not.toContain('<MISSION_CONTEXT>')
  })
})

// ---------------------------------------------------------------------------------------------
// 5 + 6. Sibling fast-cancel, verified-sibling preservation, the wake-up and the pane

const LONG_BLOCKER =
  'The seven issues (#3923, #3924, #3927, #3928, #3937, #3938, #3939) exist only on GitHub. I have no gh, shell, git, scripts/safe-merge or scripts/dev-session.sh in this worktree, so I cannot read their acceptance criteria. The contract also asks for a live DEV probe check on mb-dev, which needs the VPN and SSH. Please paste each ticket body into the task contract or a spec file, and run the live checks from Main Chat after the swarm finishes so the verdict code can be verified against them. The contract also names the admin badge copy, which lives only in the ticket comments.'

describe('5-6. a wave where one worker is blocked: unedited siblings cancel, verified siblings merge, the wake-up fits a split screen', () => {
  it('W1 passes verify and merges (DONE, 1 commit ahead), W2 reports missing_env_or_cred, W3 (no edits) is cancelled', { timeout: SLOW }, async () => {
    const repo = repoWith()
    let w3Signal: 'aborted' | 'ran' = 'ran'
    const worker: Handler = async request => {
      const task = request.task as TaskPacket
      if (task.task_id === 'W1') return doneWorker(request)
      if (task.task_id === 'W2') {
        // Let W1 finish and W3 start first, as in production.
        await new Promise(resolve => setTimeout(resolve, 150))
        return { outcome: 'FAILED', blocker: { kind: 'missing_env_or_cred', summary: LONG_BLOCKER, requested_paths: [] } } satisfies Partial_
      }
      // W3 has not edited a file; it waits for work (or a cancel) like a live model would.
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 8_000)
        request.signal?.addEventListener('abort', () => (clearTimeout(timer), (w3Signal = 'aborted'), resolve()), { once: true })
      })
      return w3Signal === 'aborted' ? { outcome: 'ABORTED' } : doneWorker(request)
    }
    const cands: Cand[] = [cand('W1', { produces_proofs: ['PR-1'] }), cand('W2'), cand('W3')]
    const orchestrator: Handler = async request => {
      const tools = request.orchestrator as NonNullable<AgentTransportRequest['orchestrator']>
      const tasks: Record<string, unknown>[] = []
      for (const c of cands) tasks.push({ ...c, receipt_hash: ((await tools.measureTask({ ...c })) as { receipt_hash: string }).receipt_hash })
      await tools.planWaves(tasks)
      return { packet: { status: 'PLANNED', total_waves: 1, task_ids: cands.map(c => c.task_id) }, planned: true }
    }
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [])), new ScriptedTransport({ orchestrator, worker }))
    // The fast cancel is proven by the abort signal: w3Signal becomes 'aborted' only when the engine aborts W3
    // before its 8 s wait ends; without the cancel W3 finishes as 'ran'. No wall-clock bound (it flakes under load).
    expect(w3Signal).toBe('aborted')
    expect(run.result.status).toBe('BLOCKED')
    expect(run.board.tasks.W1?.status).toBe('DONE')
    expect(run.board.tasks.W2?.status).toBe('FAILED')
    expect(run.board.tasks.W3?.status).toBe('ABORTED')
    expect(run.board.completed_commits).toHaveLength(1)
    expect(run.board.decisions.some(item => item.decision.startsWith(`${PARTIAL_WAVE_MERGE_DECISION} W1: verified; merged at `))).toBe(true)
    expect(repo.git('rev-list', '--count', '--first-parent', `main..${run.board.staging_branch}`)).toBe('1')

    const blocked = ofType(run.events, 'BLOCKED')
    expect(blocked).toHaveLength(1)
    const event = blocked[0] as Extract<SwarmEvent, { type: 'BLOCKED' }>
    // prose-pin-ok: a ban on the retired "nothing was merged" wording; it pins no text the reason must keep.
    expect(event.reason).not.toContain('nothing was merged')
    const blockerReason = workerBlockerOf(event.reason)
    expect(blockerReason).toMatchObject({ kind: 'MISSING_ENV_OR_CRED', task: 'W2' })
    expect(LONG_BLOCKER.startsWith((blockerReason?.summary ?? '').slice(0, 40))).toBe(true)
    // The summary is over the 500-char cap: the engine clipped it at a word boundary.
    expect(LONG_BLOCKER.length).toBeGreaterThan(500)
    const kept = event.reason.replace(/^WORKER_BLOCKER_MISSING_ENV_OR_CRED: W2: /, '')
    expect(kept.length).toBeLessThanOrEqual(500)
    expect(kept.endsWith('…')).toBe(true)
    const body = kept.replace(/ ?…$/, '')
    expect(LONG_BLOCKER.startsWith(body)).toBe(true)
    expect(LONG_BLOCKER.charAt(body.length)).toMatch(/[^A-Za-z0-9]/)
    expect(event.staging?.commits_ahead).toBe(1)

    // The wake-up Main Chat gets, from the state the Mod would hold.
    let state: SwarmUiState = hydrateFromBoard(initialUiState(), run.board)
    for (const item of run.events) state = reduceUiState(state, { type: 'SWARM_EVENT', event: item })
    const wake = formatWakePrompt(event, state, 'n1')
    const lines = wake.split('\n')
    // A wrapped sentence is read from the line it starts on to the end of its paragraph.
    const unwrapped = lines.map((_, index) => lines.slice(index, lines.indexOf('', index) === -1 ? undefined : lines.indexOf('', index)).join(' '))
    expect(unwrapped.map(stoppedStagingOf).filter(line => line !== null)).toEqual([{ wave: 1, task: 'W2', ahead: 1, noun: 'commit remains', branch: 'swarm/csv-export', base: 'main', state: 'untouched' }])
    // The BLOCKED wake-up's next step is the resolve-the-prerequisite one, whole, and no other.
    const flat = wake.replace(/\s+/g, ' ')
    expect(flat).toContain(WAKE_NEXT_STEP)
    for (const other of [WAKE_NEXT_STEP_FOLLOW_UP, WAKE_NEXT_STEP_TOOLCHAIN, WAKE_NEXT_STEP_SCOPE]) expect(flat).not.toContain(other)
    expectNames(WAKE_NEXT_STEP, 'Next:', 'prerequisite', 'gh_read', '/swarm-reset')
    // prose-pin-ok: this is the instruction Main Chat's model reads on a BLOCKED wake-up, so its wording is the contract.
    expect(WAKE_NEXT_STEP).toMatch(/^Next: resolve the named prerequisite in Main Chat \(/)
    const table = lines.filter(line => line.startsWith('|'))
    // The header columns in order: Agent and Model left-aligned, Trn right-aligned over the widest cell
    // (a worker's `1/40`: its maxTurns backstop is 40 since #34), Peak right-aligned.
    expect(tableRowOf(table[0])).toMatchObject([
      { text: 'Agent', lead: 1 },
      { text: 'Model', lead: 1 },
      { text: 'Trn', lead: 2, trail: 1 },
      { text: 'Peak', trail: 1 },
      { text: 'Tokens', lead: 1, trail: 1 },
    ])
    for (const line of table) expect(line.length).toBeLessThanOrEqual(WAKE_TABLE_MAX_COLUMNS)
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(WAKE_PROSE_COLUMNS)
    expect(lines.map(wholeRunOf).filter(line => line !== null).map(line => line?.fields.map(([name]) => name))).toEqual([['in', 'hit', 'wr', 'out']])
  })
})

describe('6. clipping, pane geometry and Main Chat capability copy', () => {
  it('clipAtWord never cuts mid-word (the "The contract al" chop) and keeps short text whole', () => {
    expect(clipAtWord('short', 500)).toBe('short')
    // Every cap from 20 to 560: the kept text is a prefix that ends on a whole word (the original
    // continues with a space there), and it is near-maximal.
    const longestWord = Math.max(...LONG_BLOCKER.split(' ').map(word => word.length))
    for (let max = 20; max <= 560; max++) {
      const cut = clipAtWord(LONG_BLOCKER, max)
      expect(cut.length, `max ${max}`).toBeLessThanOrEqual(max)
      expect(cut.endsWith('…'), `max ${max}`).toBe(true)
      const body = cut.slice(0, -1).trimEnd()
      expect(LONG_BLOCKER.startsWith(body), `max ${max}`).toBe(true)
      // Never inside a word: the original continues with a space or punctuation, not a letter or digit.
      expect(LONG_BLOCKER.charAt(body.length), `max ${max}: ${body.slice(-20)}`).toMatch(/[^A-Za-z0-9]/)
      // A sentence end at >= 60% of the cap wins; otherwise the cut loses at most one word.
      if (/[.;!?]$/.test(body)) expect(body.length, `max ${max}`).toBeGreaterThanOrEqual(Math.floor(max * 0.6))
      else expect(body.length, `max ${max}`).toBeGreaterThanOrEqual(max - longestWord - 3)
    }
    // A text with one long word and no spaces still respects the cap.
    expect(clipAtWord('x'.repeat(600), 500).length).toBeLessThanOrEqual(500)
  })

  it('the run subheader names the branch once (<= 56 cols for a 36-char slug); a set-aside draft reads `Draft set aside · <id>`', () => {
    const id = 'health-m26-grouped-verdicts-and-adm'.padEnd(36, 'x').slice(0, 36)
    const running = { ...initialUiState(), phase: 'RUNNING' as const, missionId: id, stagingBranch: `swarm/${id}`, overallProgress: { completedTasks: 0, totalTasks: 6, percent: 0 } }
    const sub = paneHeaderLines(running as SwarmUiState)[1]?.text ?? ''
    expect(sub).toBe(`swarm/${id} · 0/6 tasks`)
    expect(sub.length).toBeLessThanOrEqual(56)
    const stale = { ...initialUiState(), pendingApproval: { missionId: id, missionHash: 'a'.repeat(64), status: 'STALE_ON_EDIT' } } as unknown as SwarmUiState
    const notice = paneNoticeLines(stale).find(line => line.key === 'set-aside')?.text ?? ''
    expect(notice.split(' · ')).toEqual(['Draft set aside', id])
    expect(notice.length).toBeLessThanOrEqual(54)
  })

  it('a narrow pane body refits: the rule is redrawn exactly (no `...`), status words stay whole', () => {
    const bar = refitPaneLine({ key: 'bar', text: `${'━'.repeat(20)}${'─'.repeat(39)}  33%` }, 52)
    expect(bar.text).toHaveLength(52)
    expect(bar.text).toMatch(/^━+─+ {2}33%$/)
    for (const word of ['failed', 'blocked', 'coding', 'done', 'queued', 'needs context']) {
      const line = refitPaneLine({ key: 'task-x', text: `  ✗ w1-G2-verdicts · Fix health verdicts for probes and admin badges · ${word}`, suffix: word }, 52)
      expect(line.text.length).toBeLessThanOrEqual(52)
      expect(line.text.endsWith(` · ${word}`)).toBe(true)
    }
    const frame = paneAsciiFrame({ ...initialUiState(), phase: 'RUNNING' as const, missionId: 'x', overallProgress: { completedTasks: 1, totalTasks: 3, percent: 33 } } as SwarmUiState, 20, 'auto', 52)
    expect(frame.length).toBeGreaterThan(0)
    for (const line of frame) expect(line.length, line).toBeLessThanOrEqual(52)
  })

  it('the intent-triage skill stays under 60 lines and tells Main Chat workers do run tests', () => {
    const skill = readFileSync(join(__dirname, '..', 'skills', 'intent-triage', 'SKILL.md'), 'utf8')
    expect(skill.split('\n').length).toBeLessThan(60)
    // prose-pin-ok: SKILL.md is prompt wording Main Chat's model reads; this sentence is the instruction under test.
    expect(skill).toContain('Never tell the user workers cannot run tests')
  })

  it('a repo with no docs, scripts or env files profiles as empty', () => {
    const repo = tempRepo()
    expect(discoverRepoProfile(repo.root)).toMatchObject({ untrackedEnvFiles: { rootEnvUntracked: false, testEnvFiles: [] }, definedScripts: [] })
  })
})
