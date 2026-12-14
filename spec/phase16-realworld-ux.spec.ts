// v0.1.16 real-world UX, failing-first (from the first real-project dry run, 4 blockers in 36 s):
//   1. Main Chat keeps third-party MCP servers, WebFetch/WebSearch and session checklists, and its
//      refusals name the right way out (gh_read, scout_repo, propose_mission, /swarm-mode);
//   2. gh_read and the DevOps engine: see spec/phase16-devops-github.spec.ts;
//   3. scout_repo survives polyglot repos: 8 turns, a soft tool freeze at 6 tool turns or 18
//      calls, a partial report instead of SCOUT_FAILED, and a read-only git_info tool;
//   4. /swarm-mode locked | unlocked (person-only; never while a swarm runs);
//   5. intent-triage teaches the real-repo flow in under 60 lines.
// The Mod side (hooks/register.ts) is covered by tests/mod-shell.test.ts.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { SCOUT_REPORT_MAX_CHARS, SCOUT_REPORT_MAX_TOKENS, validateAgentTokenLedgerEntry, validateScoutReport } from '../shared/schemas'
import { formatRoutingHint, formatStatusLine, initialUiState, paneFrameLines } from '../shared/ui-state'
import { SKILL_MAX_LINES, scanPromptAudit, scanSkillBlock } from '../supervisor/code-review-check'
import {
  SCOUT_FREEZE_MESSAGE,
  SCOUT_FREEZE_TOOL_CALLS,
  SCOUT_FREEZE_TOOL_TURNS,
  SCOUT_GIT_INFO_TOOL,
  SCOUT_MAX_TURNS,
  ScoutToolBudget,
  gitInfo,
  makeScoutPreToolUse,
  runScout,
} from '../supervisor/scout-runner'
import type { SdkQueryFn } from '../supervisor/scout-runner'
import { PLUGIN_ROOT, cleanupTemp, forbidNetwork, tempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const read = (path: string) => readFileSync(join(PLUGIN_ROOT, path), 'utf8')

// ---------------------------------------------------------------------------------------------
// 3. scout_repo on real repos

type Hook = (input: unknown, id: undefined, options: { signal: AbortSignal }) => Promise<Record<string, unknown>>
const decisionOf = (out: Record<string, unknown>) => (out.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined) ?? {}
const pre = (tool_name: string, tool_input: Record<string, unknown>) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input })
const ctx = () => ({ signal: new AbortController().signal })
const messageStart = (id: string) => ({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id, usage: { input_tokens: 100, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 0, output_tokens: 1 } } } })

function mockQuery(script: (options: Record<string, unknown>) => AsyncGenerator<unknown>, captured: { prompt?: string; options?: Record<string, unknown> } = {}): SdkQueryFn {
  return ((params: { prompt: unknown; options?: Record<string, unknown> }) => {
    captured.prompt = String(params.prompt)
    captured.options = params.options ?? {}
    return script(captured.options)
  }) as unknown as SdkQueryFn
}
const fakeServer = () => ({ type: 'sdk', name: 'cswarm-scout', instance: {} }) as never

function polyglotRepo() {
  const repo = tempRepo()
  repo.write('api/server.py', 'def handler():\n    return 1\n')
  repo.write('web/src/app.ts', 'export const app = 1\n')
  repo.write('infra/main.tf', 'resource "x" "y" {}\n')
  repo.commit('feat(api): add handler for milestone 26')
  repo.write('web/src/app.ts', 'export const app = 2\n')
  return repo
}

describe('scout_repo: 8 turns, a soft tool freeze, a partial report, and git_info', () => {
  it('runs Haiku 5.5 / low for 8 turns with Read, Grep, Glob and the read-only git_info tool', async () => {
    const repo = polyglotRepo()
    const captured: { prompt?: string; options?: Record<string, unknown> } = {}
    const sdkQueryFn = mockQuery(async function* () {
      yield messageStart('m1')
      yield { type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: JSON.stringify({ answer: 'The API lives in api/server.py; the web app in web/src/app.ts.', relevant_files: ['api/server.py'], existing_patterns: [], unknowns: [] }), modelUsage: {} }
    }, captured)
    const result = await runScout({ repoRoot: repo.root, question: 'Where is the API?', sdkQueryFn, mcpServerFactory: fakeServer })
    expect(result.ok).toBe(true)
    expect(SCOUT_MAX_TURNS).toBe(8)
    expect(captured.options).toMatchObject({ model: 'claude-haiku-5-5', effort: 'low', maxTurns: 8, tools: ['Read', 'Grep', 'Glob'], allowedTools: ['Read', 'Grep', 'Glob', SCOUT_GIT_INFO_TOOL] })
    expect(Object.keys(captured.options?.mcpServers as object)).toEqual(['cswarm-scout'])
    expect(result.ledgerEntry.max_turns).toBe(8)
    // The prompt keeps the scout local and points GitHub questions elsewhere.
    expect(captured.prompt).toContain('in at most 8 turns')
    expect(captured.prompt).toMatch(/local repository files and git history only/i)
    expect(captured.prompt).toContain('3,600 characters')
    expect(scanPromptAudit('scout-prompt.md', captured.prompt ?? '')).toEqual([])
  })

  it('freezes tools after 6 tool-calling turns or 18 calls with one plain instruction to answer now', async () => {
    expect([SCOUT_FREEZE_TOOL_TURNS, SCOUT_FREEZE_TOOL_CALLS]).toEqual([6, 18])
    expect(SCOUT_FREEZE_MESSAGE).toBe('Scout tool budget reached: do not call more tools. Immediately return your final ScoutReport JSON summarizing everything discovered so far and note any uninspected areas.')
    const repo = polyglotRepo()
    let turn = 't1'
    const budget = new ScoutToolBudget(() => turn)
    const hook = makeScoutPreToolUse(repo.root, budget) as unknown as Hook
    for (let index = 1; index <= 6; index++) {
      turn = `t${index}`
      expect(decisionOf(await hook(pre('Read', { file_path: 'api/server.py' }), undefined, ctx())).permissionDecision, `turn ${index}`).not.toBe('deny')
    }
    turn = 't7'
    expect(decisionOf(await hook(pre('Read', { file_path: 'web/src/app.ts' }), undefined, ctx()))).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: SCOUT_FREEZE_MESSAGE })
    expect(budget.toolTurns).toBe(6)
    expect(budget.inspected).toEqual(['api/server.py'])

    const calls = new ScoutToolBudget(() => 'one-turn')
    const callHook = makeScoutPreToolUse(repo.root, calls) as unknown as Hook
    for (let index = 0; index < 18; index++) expect(decisionOf(await callHook(pre('Glob', { pattern: `**/*.${index}` }), undefined, ctx())).permissionDecision).not.toBe('deny')
    expect(decisionOf(await callHook(pre('Glob', { pattern: '**/*.ts' }), undefined, ctx())).permissionDecisionReason).toBe(SCOUT_FREEZE_MESSAGE)
  })

  it('a thrown "Reached maximum number of turns" becomes a partial ScoutReport from what the scout inspected, not SCOUT_FAILED', async () => {
    const repo = polyglotRepo()
    const sdkQueryFn = mockQuery(async function* (options) {
      const hook = (options.hooks as { PreToolUse: { hooks: Hook[] }[] }).PreToolUse[0]!.hooks[0]!
      yield messageStart('m1')
      await hook(pre('Read', { file_path: join(repo.root, 'api/server.py') }), undefined, ctx())
      await hook(pre('Grep', { pattern: 'handler', path: 'api' }), undefined, ctx())
      yield messageStart('m2')
      await hook(pre('Read', { file_path: 'web/src/app.ts' }), undefined, ctx())
      throw new Error('Reached maximum number of turns (8)')
    })
    const result = await runScout({ repoRoot: repo.root, question: 'How do the API and web app connect?', sdkQueryFn, mcpServerFactory: fakeServer })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.partial).toBe(true)
    expect(validateScoutReport(result.report).ok).toBe(true)
    expect(result.report.answer).toMatch(/^Partial scout report/)
    expect(result.report.relevant_files).toEqual(['api/server.py', 'web/src/app.ts'])
    expect(result.report.existing_patterns).toContain('searched: grep "handler" in api')
    expect(result.report.unknowns.join(' ')).toContain('narrower')
    expect(validateAgentTokenLedgerEntry(result.ledgerEntry).ok).toBe(true)
    expect(result.ledgerEntry).toMatchObject({ lifecycle_status: 'HARD_CAPPED', accounting_source: 'PARTIAL_ON_ABORT', max_turns: 8 })
  })

  it('an error_max_turns result or an empty final answer also comes back as a partial report', async () => {
    const repo = polyglotRepo()
    for (const result of [
      { type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 8, result: '', modelUsage: { 'claude-haiku-5-5': { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 } } },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 3, result: '   ', modelUsage: {} },
    ]) {
      const sdkQueryFn = mockQuery(async function* (options) {
        const hook = (options.hooks as { PreToolUse: { hooks: Hook[] }[] }).PreToolUse[0]!.hooks[0]!
        yield messageStart('m1')
        await hook(pre('Read', { file_path: 'infra/main.tf' }), undefined, ctx())
        yield result
      })
      const out = await runScout({ repoRoot: repo.root, question: 'What does infra hold?', sdkQueryFn, mcpServerFactory: fakeServer })
      expect(out, result.subtype).toMatchObject({ ok: true, partial: true, report: { relevant_files: ['infra/main.tf'] } })
      expect(validateAgentTokenLedgerEntry(out.ledgerEntry).ok).toBe(true)
    }
  })

  it('allows a ~900-token ScoutReport for multi-module repos', () => {
    expect([SCOUT_REPORT_MAX_CHARS, SCOUT_REPORT_MAX_TOKENS]).toEqual([3_600, 900])
    expect(validateScoutReport({ answer: 'm'.repeat(3_000), relevant_files: [], existing_patterns: [], unknowns: [] }).ok).toBe(true)
    expect(validateScoutReport({ answer: 'm'.repeat(3_601), relevant_files: [], existing_patterns: [], unknowns: [] }).ok).toBe(false)
  })

  // v0.1.18: 609 ms solo, it neared the 5 s default under the parallel suite; 30 s explicit.
  it('git_info answers status, branch, recent_log (<= 40, optional grep) and diff_stat with execFile, read-only', { timeout: 30_000 }, async () => {
    const repo = polyglotRepo()
    for (let index = 0; index < 45; index++) {
      repo.write(`notes/n${index}.md`, `${index}\n`)
      repo.commit(`chore: note ${index}`)
    }
    repo.write('web/src/app.ts', 'export const app = 3\n')
    const status = await gitInfo(repo.root, { action: 'status' })
    expect(status).toContain('## main')
    expect(status).toContain('web/src/app.ts')
    expect(await gitInfo(repo.root, { action: 'branches' })).toMatch(/current: main/)
    const log = (await gitInfo(repo.root, { action: 'recent_log', limit: 500 })).split('\n').filter(Boolean)
    expect(log).toHaveLength(40)
    expect(await gitInfo(repo.root, { action: 'recent_log', grep: 'milestone 26' })).toContain('feat(api): add handler for milestone 26')
    expect(await gitInfo(repo.root, { action: 'diff_stat' })).toContain('web/src/app.ts')
    await expect(gitInfo(repo.root, { action: 'push' } as never)).rejects.toThrow(/git_info action must be status, branches, remotes, recent_log, diff_stat or devops_surface/)
    // Nothing changed: still dirty in the same single file, still on main.
    expect(repo.git('status', '--porcelain')).toBe('M web/src/app.ts')
  })

  it('the scout hook admits git_info and counts it against the tool budget', async () => {
    const repo = polyglotRepo()
    const budget = new ScoutToolBudget(() => 't1')
    const hook = makeScoutPreToolUse(repo.root, budget) as unknown as Hook
    expect(decisionOf(await hook(pre(SCOUT_GIT_INFO_TOOL, { action: 'recent_log' }), undefined, ctx())).permissionDecision).not.toBe('deny')
    expect(decisionOf(await hook(pre('mcp__cswarm-tools__read_slice', {}), undefined, ctx())).permissionDecision).toBe('deny')
    expect(decisionOf(await hook(pre('Bash', { command: 'gh issue list' }), undefined, ctx())).permissionDecision).toBe('deny')
    expect(budget.calls).toBe(3)
  })
})

// ---------------------------------------------------------------------------------------------
// 4. /swarm-mode in the status line, pane and routing hint; 5. the skill and static gates

describe('/swarm-mode indicator, skill text and static gates', () => {
  it('no mode parks a status line; the pane names the mode on its sub line; the routing hint follows the mode', () => {
    // v0.1.16 native UX: modes are auto (default), strict (alias locked) and off (aliases unlocked, direct).
    const idle = initialUiState(true)
    expect(formatStatusLine(idle)).toBeUndefined()
    const done = { ...idle, phase: 'DONE' as const, missionId: 'm26' }
    expect(formatStatusLine(done)).toBeUndefined()
    expect(paneFrameLines(idle, 22)[0]?.text).toBe('Swarm · Ready')
    expect(paneFrameLines(idle, 22)[1]?.text).toBe('Nothing running · mode auto')
    expect(paneFrameLines(idle, 22, 'off')[1]?.text).toBe('Nothing running · mode off')
    expect(paneFrameLines(idle, 22, 'strict')[1]?.text).toBe('Nothing running · mode strict')
    expect(formatRoutingHint(idle, 'off')).toContain('/swarm')
    expect(formatRoutingHint(idle, 'strict')).toContain('gh_read')
    expect(formatRoutingHint(idle)).not.toMatch(/Skill\(|intent-triage/)
  })

  it('every slash command, /swarm-mode included, is Skill-blocked: 8 commands', () => {
    const register = read('hooks/register.ts')
    expect(scanSkillBlock('hooks/register.ts', register)).toEqual([])
    expect(register).toMatch(/PERSON_ONLY_COMMANDS[^=]*=\s*new Set\(\[[^\]]*'swarm-mode'/)
    for (const name of ['GH_LOCKDOWN_MESSAGE', 'HOST_LOCKDOWN_MESSAGE', 'LOCKDOWN_MESSAGE']) {
      const text = new RegExp(`export const ${name} = '([^']*)'`).exec(register)?.[1] ?? ''
      expect(text.length, name).toBeGreaterThan(0)
      expect(text.length, name).toBeLessThanOrEqual(90)
    }
  })

  it('intent-triage teaches the real-repo flow in under 60 lines and passes the prompt audit', () => {
    const skill = read('skills/intent-triage/SKILL.md')
    expect(skill.replace(/\n$/, '').split('\n').length).toBeLessThan(SKILL_MAX_LINES)
    expect(scanPromptAudit('skills/intent-triage/SKILL.md', skill)).toEqual([])
    for (const needle of ['gh_read', 'gh_user', 'WebFetch', 'mcp__', 'scout_repo', '/swarm-mode auto', 'strict', '`locked`', '`unlocked`', 'one batch']) expect(skill, needle).toContain(needle)
  })
})
