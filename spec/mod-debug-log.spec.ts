// #103 (audit F36): the Mod's bounded debug log. The Mod (no fs) sends each batch of swallowed
// errors through `supervisor-cli mod-log`; the log keeps every counter and the newest lines only;
// /swarm-doctor shows the counters.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { main } from '../supervisor/cli'
import { MOD_DEBUG_WARN_WINDOW_MS, checkModDebug, runDoctor } from '../supervisor/doctor'
import { MOD_DEBUG_LOG_MAX_LINES, appendModDebugLog, modDebugLogPath, parseModDebugBatch, readModDebugLog } from '../supervisor/mod-debug-log'
import { cleanupTemp, expectFailure, expectNames, tempRepo } from './helpers'

afterEach(() => {
  vi.restoreAllMocks()
  cleanupTemp()
})

async function cli(args: string[]): Promise<{ code: number; json: Record<string, unknown> }> {
  let out = ''
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => ((out += chunk), true)) as never)
  const code = await main(args)
  vi.restoreAllMocks()
  return { code, json: JSON.parse(out) as Record<string, unknown> }
}

describe('mod-log: the bounded Mod debug log (#103)', () => {
  it('adds each batch to the counters and keeps only the newest lines', () => {
    const repo = tempRepo()
    const lines = Array.from({ length: 20 }, (_, i) => ({ kind: 'dropped_event' as const, text: `drop ${i}\nsecond row` }))
    const rounds = Math.ceil(MOD_DEBUG_LOG_MAX_LINES / 20) + 2
    for (let round = 0; round < rounds; round += 1) appendModDebugLog(repo.root, { counts: { dropped_event: 20, failed_wakeup: 1 }, lines })
    const log = readModDebugLog(repo.root)
    expect(log?.counters).toEqual({ dropped_event: 20 * rounds, failed_wakeup: rounds, reattach_error: 0, mod_error: 0 })
    expect(log?.lines).toHaveLength(MOD_DEBUG_LOG_MAX_LINES)
    // Lines are flattened to one row each.
    expect(log?.lines.every(line => !/[\r\n]/.test(line.text))).toBe(true)
  })

  it('an unreadable log is started afresh instead of refusing the batch', () => {
    const repo = tempRepo()
    mkdirSync(join(repo.root, '.swarm'), { recursive: true })
    writeFileSync(modDebugLogPath(repo.root), 'not json')
    appendModDebugLog(repo.root, { counts: { reattach_error: 2 }, lines: [] })
    expect(readModDebugLog(repo.root)?.counters.reattach_error).toBe(2)
  })

  it('a batch with an unknown kind, a bad count or too many lines is a USAGE error', async () => {
    await expectFailure(() => parseModDebugBatch({ counts: { nope: 1 }, lines: [] }), 'USAGE', 'PREREQUISITE')
    await expectFailure(() => parseModDebugBatch({ counts: { mod_error: -1 }, lines: [] }), 'USAGE', 'PREREQUISITE')
    await expectFailure(() => parseModDebugBatch({ counts: {}, lines: Array.from({ length: 21 }, () => ({ kind: 'mod_error', text: 'x' })) }), 'USAGE', 'PREREQUISITE')
  })

  it('the CLI subcommand writes the batch to .swarm/mod-debug.json and answers the counters', async () => {
    const repo = tempRepo()
    const batch = { counts: { failed_wakeup: 1 }, lines: [{ kind: 'failed_wakeup', text: 'cswarm · DONE wake-up: PROMPT_FAULT' }] }
    const out = await cli(['mod-log', '--repo', repo.root, '--entries-json', JSON.stringify(batch)])
    expect(out.code).toBe(0)
    expect(out.json).toMatchObject({ ok: true, counters: { failed_wakeup: 1, dropped_event: 0 }, lines: 1 })
    expect(JSON.parse(readFileSync(modDebugLogPath(repo.root), 'utf8'))).toMatchObject({ counters: { failed_wakeup: 1 } })
    const refused = await cli(['mod-log', '--repo', repo.root, '--entries-json', '{"counts":{"nope":1},"lines":[]}'])
    expect(refused.code).not.toBe(0)
    expect(refused.json).toMatchObject({ ok: false, error: { code: 'USAGE' } })
  })
})

describe('/swarm-doctor shows the Mod counters (#103)', () => {
  it('no log: no mod_debug check, so a repo the Mod never logged reads as before', () => {
    const repo = tempRepo()
    expect(checkModDebug(repo.root)).toBeUndefined()
    expect(runDoctor({ repo: repo.root }).checks.map(check => check.id)).not.toContain('mod_debug')
    expect(existsSync(modDebugLogPath(repo.root))).toBe(false)
  })

  it('a failed wake-up is a WARN naming every counter and the newest line', () => {
    const repo = tempRepo()
    appendModDebugLog(repo.root, { counts: { failed_wakeup: 1, dropped_event: 3 }, lines: [{ kind: 'failed_wakeup', text: 'PROMPT_FAULT' }] })
    const check = runDoctor({ repo: repo.root }).checks.find(c => c.id === 'mod_debug')
    expect(check?.status).toBe('WARN')
    expect(check?.detail.match(/\d+(?= )/g)).toEqual(['3', '1', '0', '0'])
    expectNames(check?.issues?.[0] ?? '', 'failed_wakeup', 'PROMPT_FAULT')
  })

  it('an error older than the warn window no longer WARNs; its counters stay in the detail', () => {
    const repo = tempRepo()
    const at = Date.parse('2026-01-01T00:00:00.000Z')
    appendModDebugLog(repo.root, { counts: { reattach_error: 2 }, lines: [{ kind: 'reattach_error', text: 'STATUS_FAULT' }] }, new Date(at))
    expect(checkModDebug(repo.root, at + MOD_DEBUG_WARN_WINDOW_MS - 1)?.status).toBe('WARN')
    const old = checkModDebug(repo.root, at + MOD_DEBUG_WARN_WINDOW_MS)
    expect(old?.status).toBe('PASS')
    expect(old?.issues).toBeUndefined()
    expect(old?.detail.match(/\d+(?= )/g)).toEqual(['0', '0', '2', '0'])
    // The doctor runs on the wall clock: a 2026-01-01 error is long past.
    expect(runDoctor({ repo: repo.root }).checks.find(c => c.id === 'mod_debug')?.status).toBe('PASS')
  })

  it('a log with every counter at zero passes', () => {
    const repo = tempRepo()
    appendModDebugLog(repo.root, { counts: {}, lines: [] })
    expect(checkModDebug(repo.root)?.status).toBe('PASS')
  })
})
