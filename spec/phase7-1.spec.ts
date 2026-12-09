// Phase 7.1: what the first live interactive session exposed.
// - validate-mission normalizes what Main Chat cannot get right itself (in-repo absolute scope
//   paths, an omitted acceptance, an omitted anchor_hash) and still refuses everything unsafe.
// - The SDK runners gate tools with PreToolUse alone: no canUseTool for allowedTools to shadow.
// No model, no network.
import { readFileSync, realpathSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { anchorHashPreimage } from '../shared/schemas'
import type { MissionPacket } from '../shared/schemas'
import { normalizeMissionInput } from '../supervisor/mission-validate'
import { makeScoutPreToolUse, runScout } from '../supervisor/scout-runner'
import { sha256Hex } from '../supervisor/support'
import { CSWARM_TOOL_NAME_PREFIX, SdkAgentTransport, preToolUseHook } from '../supervisor/transport'
import { CLI, SLOW, anchorOf, missionOf, repoWith } from './engine-fixtures'
import { cleanupTemp, forbidNetwork, runCli, tempDir } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

/** What Sonnet sent live: no anchor_hash, no acceptance, absolute in-repo scope paths. */
function liveShapedMission(root: string): Record<string, unknown> {
  const { anchor_hash: _dropped, ...anchor } = anchorOf(['OC-1', 'OC-2'], [])
  const { acceptance: _none, ...rest } = missionOf(anchor as MissionPacket['outcome_anchor'], { scope: [`${root}/src/index.ts`, `${root}/todo.mjs`] })
  return rest
}

const proposalOf = (root: string) => JSON.parse(readFileSync(join(root, '.swarm/proposed-mission.json'), 'utf8')) as { mission: MissionPacket; anchor_hash: string; mission_hash: string }

describe('7.1 validate-mission normalization', () => {
  it('computes an omitted anchor_hash, relativizes <repoRoot>/... scope paths and defaults acceptance, then locks the result', { timeout: SLOW }, async () => {
    const repo = repoWith({ 'todo.mjs': 'export {}\n' })
    const raw = liveShapedMission(repo.root)
    const ran = await runCli(CLI, ['validate-mission', '--repo', repo.root, '--mission-json', JSON.stringify(raw)], repo.root)
    expect(ran.code).toBe(0)
    const anchor = (raw.outcome_anchor as Parameters<typeof anchorHashPreimage>[0])
    const expectedAnchor = sha256Hex(anchorHashPreimage(anchor))
    expect(ran.json).toMatchObject({ ok: true, anchor_hash: expectedAnchor, proposal_path: '.swarm/proposed-mission.json' })
    const mission = ran.json.mission as MissionPacket
    expect(mission.scope).toEqual(['src/index.ts', 'todo.mjs'])
    expect(mission.acceptance).toEqual(['Outcome OC-1 holds for every exported report', 'Outcome OC-2 holds for every exported report'])
    expect(mission.outcome_anchor.anchor_hash).toBe(expectedAnchor)

    // The stored proposal holds the stamped, normalized mission, and its hash is that mission's.
    const stored = proposalOf(repo.root)
    expect(stored.mission).toEqual(mission)
    expect(stored.anchor_hash).toBe(expectedAnchor)
    expect(stored.mission_hash).toBe(ran.json.mission_hash)
    const approval = await runCli(CLI, ['check-approval', '--repo', repo.root, '--mission-hash', String(ran.json.mission_hash)], repo.root)
    expect(approval.json).toMatchObject({ ok: true })
  })

  it('relativizes a path given under the realpath of a symlinked repo root', () => {
    const repo = repoWith()
    const link = join(tempDir(), 'linked-repo')
    symlinkSync(repo.root, link)
    const out = normalizeMissionInput(link, { scope: [`${realpathSync(repo.root)}/src/index.ts`, `${link}/src`] }) as { scope: string[] }
    expect(out.scope).toEqual(['src/index.ts', 'src'])
  })

  it('still refuses absolute paths outside the repo, .. traversal, .swarm/ and .git/', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const raw = { ...liveShapedMission(repo.root), scope: ['/etc/passwd', `${repo.root}/../escape.ts`, `${repo.root}/.swarm/board.json`, `${repo.root}/.git/config`, 'src'] }
    const ran = await runCli(CLI, ['validate-mission', '--repo', repo.root, '--mission-json', JSON.stringify(raw)], repo.root)
    expect(ran.code).toBe(1)
    expect(ran.json.ok).toBe(false)
    expect(ran.json.mission).toBeUndefined()
    const errors = (ran.json.errors as string[]).join('\n')
    expect(errors).toContain('$.scope[0]: path is absolute')
    expect(errors).toContain('$.scope[1]: path contains a parent traversal (..)')
    expect(errors).toContain('$.scope[2]: ".swarm/board.json" is inside .swarm/')
    expect(errors).toContain('$.scope[3]: path enters .git')
    expect(() => readFileSync(join(repo.root, '.swarm/proposed-mission.json'))).toThrow()
  })

  it('a non-empty anchor_hash that does not match is still refused fail-closed', { timeout: SLOW }, async () => {
    const repo = repoWith()
    const good = missionOf(anchorOf(['OC-1'], []))
    const raw = { ...good, outcome_anchor: { ...good.outcome_anchor, anchor_hash: 'f'.repeat(64) } }
    const ran = await runCli(CLI, ['validate-mission', '--repo', repo.root, '--mission-json', JSON.stringify(raw)], repo.root)
    expect(ran.code).toBe(1)
    expect((ran.json.errors as string[]).join('\n')).toContain(`$.outcome_anchor.anchor_hash: ${'f'.repeat(64)} != sha256(canonical anchor)`)
  })

  it('leaves a given acceptance alone, and does not mutate its input', () => {
    const repo = repoWith()
    const raw = { ...missionOf(anchorOf(['OC-1'], [])), acceptance: ['CSV opens in a spreadsheet'] }
    const before = JSON.stringify(raw)
    const out = normalizeMissionInput(repo.root, raw) as MissionPacket
    expect(out.acceptance).toEqual(['CSV opens in a spreadsheet'])
    expect(JSON.stringify(raw)).toBe(before)
    expect(normalizeMissionInput(repo.root, [1, 2])).toEqual([1, 2])
  })
})

type Hook = (input: unknown, id: string | undefined, ctx: { signal: AbortSignal }) => Promise<Record<string, unknown>>
const ctx = () => ({ signal: new AbortController().signal })
const pre = (tool_name: string, tool_input: Record<string, unknown>) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input })
const decisionOf = (out: Record<string, unknown>) => (out.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision ?? 'pass'

describe('7.1 PreToolUse is the one gate (no shadowed canUseTool)', () => {
  it('the scout hook denies unlisted tools and .swarm/, .git/ and out-of-repo paths; allows repo reads', async () => {
    const repo = repoWith()
    const hook = makeScoutPreToolUse(repo.root) as unknown as Hook
    for (const [tool, input] of [
      ['Write', { file_path: join(repo.root, 'src/a.ts'), content: 'x' }],
      ['Bash', { command: 'ls' }],
      ['mcp__cswarm-mod__scout_repo', { question: 'x' }],
      ['Read', { file_path: join(repo.root, '.swarm', 'receipt.key') }],
      ['Read', { file_path: join(repo.root, '.git', 'config') }],
      ['Read', { file_path: '/etc/passwd' }],
      ['Glob', { pattern: '../**/*.ts' }],
      ['Grep', { pattern: 'key', path: join(repo.root, '.swarm') }],
    ] as const) {
      expect(decisionOf(await hook(pre(tool, input), 't', ctx())), `${tool} ${JSON.stringify(input)}`).toBe('deny')
    }
    expect(decisionOf(await hook(pre('Read', { file_path: join(repo.root, 'src/index.ts') }), 't', ctx()))).toBe('pass')
    // A root Grep with no glob is rewritten to exclude .swarm/ and .git/.
    const rooted = await hook(pre('Grep', { pattern: 'x' }), 't', ctx())
    expect(rooted).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { glob: expect.any(String) } } })
  })

  it('the worker hook allows only the run\'s own cswarm-tools', async () => {
    const hook = preToolUseHook(['read_slice', 'list_files']) as unknown as Hook
    for (const tool of ['Bash', 'Read', 'Write', 'mcp__cswarm-tools__surgical_edit', 'mcp__other__read_slice', `${CSWARM_TOOL_NAME_PREFIX}read_slice_x`]) {
      expect(decisionOf(await hook(pre(tool, {}), 't', ctx())), tool).toBe('deny')
    }
    expect(await hook(pre(`${CSWARM_TOOL_NAME_PREFIX}read_slice`, { path: 'src/index.ts' }), 't', ctx())).toEqual({})
  })

  it('runScout and SdkAgentTransport pass allowedTools + PreToolUse and no canUseTool', async () => {
    const repo = repoWith()
    const seen: Record<string, unknown>[] = []
    // eslint-disable-next-line require-yield
    const sdkQueryFn = ((args: { options: Record<string, unknown> }) => {
      seen.push(args.options)
      return (async function* () {
        yield { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, result: '', modelUsage: {} }
      })()
    }) as never
    await runScout({ repoRoot: repo.root, question: 'Where is the index?', sdkQueryFn }).catch(() => undefined)
    const transport = new SdkAgentTransport({ sdkQueryFn, mcpServerFactory: () => ({ type: 'sdk', name: 'cswarm-tools', instance: {} }) as never })
    await transport
      .runAgent({
        role: 'haiku_grunt',
        agentRunId: 'w1-T1',
        ledgerRole: 'worker',
        missionId: 'csv-export',
        wave: 1,
        taskId: 'T1',
        taskTitle: 'probe',
        prompt: { tier: 'haiku', model: 'claude-haiku-5-5', effort: 'low', systemPrompt: 'x', userMessage: 'y' } as never,
        repoRoot: repo.root,
        cwd: repo.root,
      })
      .catch(() => undefined)
    expect(seen).toHaveLength(2)
    for (const options of seen) {
      expect(options.canUseTool).toBeUndefined()
      expect(Array.isArray(options.allowedTools) && (options.allowedTools as unknown[]).length > 0).toBe(true)
      expect((options.hooks as { PreToolUse?: unknown[] }).PreToolUse).toHaveLength(1)
    }
    expect(seen[1]?.allowedTools).toEqual([`${CSWARM_TOOL_NAME_PREFIX}read_slice`, `${CSWARM_TOOL_NAME_PREFIX}grep_repo`, `${CSWARM_TOOL_NAME_PREFIX}list_files`])
  })
})
