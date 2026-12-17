// v0.2 E7.1 (#61, F19): ticket bodies are stored untruncated in `.swarm/milestones/<id>/tickets/<n>.md`,
// the orchestrator's <MISSION_CONTEXT> carries a digest of every ticket, every cut a model sees says
// how many chars it left out, and the planner's read_ticket tool reads a stored body whole, page by page.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import type { GhExec } from '../supervisor/gh-read'
import { CONTEXT_FILE_MAX_CHARS, contextFileRel, preflightAndHydrate, ticketFileRel } from '../supervisor/preflight'
import { buildOrchestratorPrompt, cutExplicit, missionContextBlock } from '../supervisor/prompts'
import { ROLE_TOOLS, buildSessionTools } from '../supervisor/transport'
import { anchorOf, missionOf, repoWith } from './engine-fixtures'

/** A fake `gh`: issue view answers from `issues`; everything else is empty. */
function fakeGh(issues: Record<number, { title: string; body: string }>): GhExec {
  return async (file, args) => {
    if (file === 'git') return { code: 0, stdout: 'git@github.com:acme/app.git\n', stderr: '' }
    if (args[0] === 'issue' && args[1] === 'view') {
      const issue = issues[Number(args[2])]
      if (issue === undefined) return { code: 1, stdout: '', stderr: 'not found' }
      return { code: 0, stdout: JSON.stringify({ number: Number(args[2]), title: issue.title, state: 'OPEN', labels: [], body: issue.body }), stderr: '' }
    }
    return { code: 0, stdout: '[]', stderr: '' }
  }
}

/** A body of about `chars` chars, every line distinct, so any lost or repeated span changes it. */
function bodyOf(ticket: number, chars: number): string {
  const lines: string[] = []
  for (let i = 1; lines.join('\n').length < chars; i += 1) lines.push(`T${ticket} line ${i}: the handler for case ${i * 7} returns status ${(i * 13) % 500}.`)
  return lines.join('\n')
}

/** An explicit cut `<head>\n…N more chars, use read_ticket(n[, offset=K])` as its parts, or null for an uncut text. */
function cutOf(text: string): { head: string; more: number; ticket?: number; offset?: number } | null {
  const m = /^(?:([\s\S]*)\n)?…(\d+) more chars, (?:use read_ticket\((\d+)(?:, offset=(\d+))?\).*|.+)$/.exec(text)
  if (m === null) return null
  return { head: m[1] ?? '', more: Number(m[2]), ...(m[3] === undefined ? {} : { ticket: Number(m[3]) }), ...(m[4] === undefined ? {} : { offset: Number(m[4]) }) }
}

/** `## #N <title> (state)` sections of a context file, with their bodies. */
function ticketSectionsOf(context: string): { ticket: number; body: string }[] {
  return context.split(/^(?=## )/m).flatMap(section => {
    const m = /^## #(\d+) .+\n\n([\s\S]*?)\n*$/.exec(section)
    return m === null ? [] : [{ ticket: Number(m[1]), body: m[2] as string }]
  })
}

/** A read_ticket handler over the real tool definition, with a pass-through breaker. */
function readTicketTool(repoRoot: string, missionId: string): (args: { n: number; offset?: number }) => Promise<{ text: string; isError: boolean }> {
  const breaker = { currentTurn: 1, isFastFailed: false, checkTool: () => ({ allow: true }), boundToolOutput: (text: string) => ({ text, truncated: false, chars: text.length }) }
  const session = { request: { role: 'opus_orchestrator', repoRoot, missionId }, breaker, startedMs: 0, nowMs: () => 0 }
  const tool = buildSessionTools(session as never).find(item => item.name === 'read_ticket')
  if (tool === undefined) throw new Error('the orchestrator has no read_ticket tool')
  return async args => {
    const out = (await tool.handler(args as never, undefined as never)) as { content: { text: string }[]; isError?: boolean }
    // The clock footer rides on every tool result; the page is what precedes it.
    return { text: (out.content[0]?.text ?? '').replace(/\n\[clock: [^\]]*\]$/, ''), isError: out.isError === true }
  }
}

describe('E7.1 · untruncated ticket store and read_ticket (#61)', () => {
  it('a 30 KB ticket is stored whole and read back whole through read_ticket, page by page', async () => {
    const repo = repoWith()
    const body = bodyOf(61, 30 * 1024)
    const plan = { id: 'big-ticket', goal: 'Implement #61', files: ['src/index.ts'], checks: ['the handler returns each status'], verify: ['true'] }
    const result = await preflightAndHydrate(repo.root, plan, { tickets: [61] }, { exec: fakeGh({ 61: { title: 'Big ticket', body } }) })
    expect(result.ok, JSON.stringify(result.failures)).toBe(true)
    expect(readFileSync(join(repo.root, ...ticketFileRel('big-ticket', 61).split('/')), 'utf8')).toBe(body)

    expect(ROLE_TOOLS.opus_orchestrator).toContain('read_ticket')
    const read = readTicketTool(repo.root, 'big-ticket')
    let joined = ''
    let offset: number | undefined = 0
    let pages = 0
    while (offset !== undefined) {
      const page = await read({ n: 61, offset })
      expect(page.isError).toBe(false)
      const cut = cutOf(page.text)
      joined += cut === null ? page.text : cut.head
      if (cut !== null) expect(cut.offset).toBe(joined.length)
      if (cut !== null) expect(cut.more).toBe(body.length - joined.length)
      offset = cut?.offset
      pages += 1
    }
    expect(joined).toBe(body)
    expect(pages).toBeGreaterThan(1)
    // A ticket the mission never fetched is an error, not an empty body.
    expect(await read({ n: 62 })).toMatchObject({ isError: true })
  })

  // The unbroken spec (no whitespace near its cut) once filled the file to the last char, and the
  // file's own cut then took the last ticket's read_ticket line (review of #61, fix 1).
  it.each([
    { kind: 'worded', spec: `# Batch spec\n\n${bodyOf(1, 40_000)}\n`, ticketChars: 9_000, tickets: [101, 102, 103, 104, 105] },
    { kind: 'unbroken', spec: 'x'.repeat(40_000), ticketChars: 16 * 1024, tickets: [101, 102, 103, 104, 105] },
    // A spec-only file: the spec is the last section (review of #61, re-review fix 1).
    { kind: 'unbroken, ticketless', spec: 'x'.repeat(40_000), ticketChars: 0, tickets: [] },
    { kind: 'emoji, ticketless', spec: '\u{1F600}'.repeat(15_000), ticketChars: 0, tickets: [] },
  ])('the context file digests every ticket of the batch and every cut in it is explicit, beside a large $kind spec_file', async ({ spec, ticketChars, tickets }) => {
    const bodies = Object.fromEntries(tickets.map(n => [n, bodyOf(n, ticketChars)]))
    const repo = repoWith({ '.swarm/specs/batch.md': spec })
    const plan = { id: 'five-tickets', goal: 'Implement the batch', files: ['src/index.ts'], checks: ['every ticket behaves'], verify: ['true'] }
    const issues = Object.fromEntries(tickets.map(n => [n, { title: `Ticket ${n}`, body: bodies[n] as string }]))
    const result = await preflightAndHydrate(repo.root, plan, { tickets, spec_file: '.swarm/specs/batch.md' }, { exec: fakeGh(issues) })
    expect(result.ok, JSON.stringify(result.failures)).toBe(true)
    const context = readFileSync(join(repo.root, ...contextFileRel('five-tickets').split('/')), 'utf8')
    expect(context.length).toBeLessThanOrEqual(CONTEXT_FILE_MAX_CHARS)

    const sections = ticketSectionsOf(context)
    expect(sections.map(section => section.ticket)).toEqual(tickets)
    for (const section of sections) {
      const cut = cutOf(section.body)
      const whole = bodies[section.ticket] as string
      expect(cut?.ticket).toBe(section.ticket)
      expect(whole.startsWith(cut?.head ?? '\u0000')).toBe(true)
      expect((cut?.head.length ?? 0) + (cut?.more ?? 0)).toBe(whole.length)
      // Each body is on disk whole, for read_ticket.
      expect(readFileSync(join(repo.root, ...ticketFileRel('five-tickets', section.ticket).split('/')), 'utf8')).toBe(whole)
    }
    const specSection = context.split(/^(?=## )/m).find(section => section.startsWith('## spec_file:')) ?? ''
    const specCut = cutOf(specSection.replace(/^## spec_file: .+\n\n/, '').trimEnd())
    expect(specCut?.more).toBeGreaterThan(0)
    expect((specCut?.head.length ?? 0) + (specCut?.more ?? 0)).toBe(spec.trim().length)
    // The spec's rest is readable nowhere, so it comes before the digests (tickets page through read_ticket).
    expect(specCut?.head.length).toBeGreaterThan(15_000)

    // The orchestrator prompt (with a file index at its full share) carries every ticket digest uncut.
    const anchor = anchorOf(['OC-1'], [])
    const prompt = buildOrchestratorPrompt({
      mission: missionOf(anchor),
      anchor,
      base_commit: 'a'.repeat(40),
      staging_head: 'b'.repeat(40),
      mode: { kind: 'INITIAL' },
      context,
      file_index: bodyOf(9, 5_000),
    })
    const shown = /<MISSION_CONTEXT>\n([\s\S]*?)\n<\/MISSION_CONTEXT>/.exec(prompt.userMessage)?.[1] ?? ''
    expect(shown).toBe(context.trim())
  })

  it('a re-proposal drops the earlier plan\'s tickets; a spec_file ticket is not in the store; only the orchestrator has read_ticket', async () => {
    const repo = repoWith({ '.swarm/specs/s.md': '# Spec\n\n## #303 Documented here\n\nThe badge reads warn.\n' })
    const plan = { id: 'shrinking', goal: 'Implement the batch', files: ['src/index.ts'], checks: ['every ticket behaves'], verify: ['true'] }
    const exec = fakeGh({ 301: { title: 'One', body: bodyOf(301, 500) }, 302: { title: 'Two', body: bodyOf(302, 500) } })
    expect((await preflightAndHydrate(repo.root, plan, { tickets: [301, 302] }, { exec })).ok).toBe(true)
    const read = readTicketTool(repo.root, 'shrinking')
    expect(await read({ n: 302 })).toMatchObject({ isError: false })
    expect((await preflightAndHydrate(repo.root, plan, { tickets: [301, 303], spec_file: '.swarm/specs/s.md' }, { exec })).ok).toBe(true)
    expect(await read({ n: 301 })).toMatchObject({ isError: false })
    for (const n of [302, 303]) {
      const answer = await read({ n })
      expect(answer.isError).toBe(true)
      expect(answer.text.split(':')[0]).toBe('FILE_NOT_FOUND')
    }
    expect(['haiku_grunt', 'sonnet_coder', 'opus_orchestrator', 'opus_reviewer'].filter(role => ROLE_TOOLS[role as keyof typeof ROLE_TOOLS].includes('read_ticket'))).toEqual(['opus_orchestrator'])
  })

  it('hundreds of long-titled tickets still give a file within CONTEXT_FILE_MAX_CHARS, its own cut explicit', async () => {
    const tickets = Array.from({ length: 200 }, (_, i) => 1_000 + i)
    const issues = Object.fromEntries(tickets.map(n => [n, { title: `Ticket ${n} ${'long title word '.repeat(10)}`, body: bodyOf(n, 300) }]))
    const repo = repoWith()
    const plan = { id: 'many-tickets', goal: 'Implement the batch', files: ['src/index.ts'], checks: ['every ticket behaves'], verify: ['true'] }
    const r = await preflightAndHydrate(repo.root, plan, { tickets, allow_large_scope: true }, { exec: fakeGh(issues) })
    expect(r.ok ? [] : r.failures).toEqual([])
    const context = readFileSync(join(repo.root, ...contextFileRel('many-tickets').split('/')), 'utf8')
    expect(context.length).toBeLessThanOrEqual(CONTEXT_FILE_MAX_CHARS)
    expect(cutOf(context.trimEnd())?.more).toBeGreaterThan(0)
    // The store still holds every body, the last ticket's included.
    expect(readFileSync(join(repo.root, ...ticketFileRel('many-tickets', 1_199).split('/')), 'utf8')).toBe(issues[1_199]?.body)
  })

  it('cuts and read_ticket pages never split a code point', async () => {
    const text = '\u{1F600}'.repeat(2_000)
    for (const max of [1_000, 1_001]) {
      const cut = cutOf(cutExplicit(text, max, 'use read_ticket(1)'))
      const head = cut?.head ?? '\uD800'
      expect(Buffer.from(head, 'utf8').toString('utf8')).toBe(head)
      expect(head.length + (cut?.more ?? 0)).toBe(text.length)
    }
    const repo = repoWith()
    const plan = { id: 'emoji-ticket', goal: 'Implement the batch', files: ['src/index.ts'], checks: ['every ticket behaves'], verify: ['true'] }
    expect((await preflightAndHydrate(repo.root, plan, { tickets: [7] }, { exec: fakeGh({ 7: { title: 'Emoji', body: text } }) })).ok).toBe(true)
    const page = await readTicketTool(repo.root, 'emoji-ticket')({ n: 7, offset: 1 })
    expect(page.text.codePointAt(0)).toBe(0x1f600)
  })

  it('a <MISSION_CONTEXT> cut says how many chars it left out', () => {
    const text = bodyOf(7, 5_000)
    const block = missionContextBlock(text, 1_000)
    const inner = /^<MISSION_CONTEXT>\n([\s\S]*)\n<\/MISSION_CONTEXT>$/.exec(block)?.[1] ?? ''
    expect(inner.length).toBeLessThanOrEqual(1_000)
    const cut = cutOf(inner)
    expect(text.startsWith(cut?.head ?? '\u0000')).toBe(true)
    expect((cut?.head.length ?? 0) + (cut?.more ?? 0)).toBe(text.length)
  })
})
