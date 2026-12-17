// v0.2 E7.6 (#193): propose_mission's ticket hydration parses gh's JSON answer before it scrubs it.
// A secret rule run over the raw JSON text ate the quotes and escapes around a secret-like string,
// so a ticket whose body held `API_KEY="x"` (or an unterminated private key) was refused as a
// fetch failure although gh answered fine. Now it hydrates, and what is stored is redacted.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import type { GhExec } from '../supervisor/gh-read'
import { TICKET_FAILURE_DETAIL_MAX_CHARS, TICKET_FETCH_MAX_BYTES, contextFileRel, preflightAndHydrate, ticketFileRel } from '../supervisor/preflight'
import { REDACTED } from '../supervisor/scrub'
import { repoWith } from './engine-fixtures'

/** A fake `gh` whose issue view gives `answer` for every number. */
function ghAnswering(answer: { code: number; stdout: string; stderr: string }): GhExec {
  return async (file, args) => {
    if (file === 'git') return { code: 0, stdout: 'git@github.com:acme/app.git\n', stderr: '' }
    if (args[0] === 'issue' && args[1] === 'view') return answer
    return { code: 0, stdout: '[]', stderr: '' }
  }
}

/** A fake `gh` whose issue view answers `body` for every number, as real gh JSON. */
function fakeGh(title: string, body: string, label = 'bug'): GhExec {
  return ghAnswering({ code: 0, stdout: JSON.stringify({ number: 193, title, state: 'OPEN', labels: [{ name: label }], body }), stderr: '' })
}

/** The `<why>` of the single UNRESOLVED_TICKETS refusal `#193 could not be fetched (<why>) and spec_file has no heading for it`. */
function refusalWhy(result: { ok: boolean; failures?: { code: string; detail: string }[] }): string | undefined {
  expect(result.ok).toBe(false)
  expect(result.failures?.map(failure => failure.code)).toEqual(['PREFLIGHT_UNRESOLVED_TICKETS'])
  return /^#193 could not be fetched \(([\s\S]+)\) and spec_file has no heading for it$/.exec(result.failures?.[0]?.detail ?? '')?.[1]
}

const TOKEN = 'ghp_Ab12Cd34Ef56Gh78Ij90Kl12Mn34Op56Qr78'
const PLAN = { id: 'secret-body', goal: 'Implement #193', files: ['src/index.ts'], checks: ['the handler reads the key from env'], verify: ['true'] }

describe('E7.6 · ticket hydration scrubs after the JSON parse (#193)', () => {
  it.each([
    { kind: 'a quoted KEY= assignment and a gh token', body: `Set API_KEY="abc123" in .env\nThen call with ${TOKEN}.\nDone.`, secrets: ['abc123', TOKEN], kept: ['Done.'] },
    { kind: 'an unterminated private key', body: `Steps:\n1. load the key\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAq7\n"quoted" tail`, secrets: ['MIIEpAIBAAKCAQEAq7'], kept: ['1. load the key'] },
  ])('a body with $kind hydrates, and its stored body and context file hold the marker, not the secret', async ({ body, secrets, kept }) => {
    const repo = repoWith()
    const result = await preflightAndHydrate(repo.root, PLAN, { tickets: [193] }, { exec: fakeGh('Secret body', body) })
    expect(result.failures ?? []).toEqual([])
    expect(result.ok).toBe(true)

    const stored = readFileSync(join(repo.root, ...ticketFileRel('secret-body', 193).split('/')), 'utf8')
    const context = readFileSync(join(repo.root, ...contextFileRel('secret-body').split('/')), 'utf8')
    for (const text of [stored, context]) {
      expect(text).toContain(REDACTED)
      for (const secret of secrets) expect(text).not.toContain(secret)
      for (const line of kept) expect(text).toContain(line)
    }
    // The ticket's own heading (title, state, labels) survives the parse.
    expect(context).toMatch(/^## #193 Secret body \(open; bug\)$/m)
  })

  it('a secret in the title and in a label is redacted in the context heading', async () => {
    const repo = repoWith()
    const result = await preflightAndHydrate(repo.root, PLAN, { tickets: [193] }, { exec: fakeGh(`Rotate ${TOKEN}`, 'Plain body.', `leak-${TOKEN}`) })
    expect(result.ok).toBe(true)
    const context = readFileSync(join(repo.root, ...contextFileRel('secret-body').split('/')), 'utf8')
    const heading = context.split('\n').find(line => line.startsWith('## #193 ')) ?? ''
    expect(heading).toBe(`## #193 Rotate ${REDACTED} (open; leak-${REDACTED})`)
    expect(context).not.toContain(TOKEN)
  })

  it('a gh failure names its exit code and carries the scrubbed first error line, never the token', async () => {
    const repo = repoWith()
    const why = refusalWhy(await preflightAndHydrate(repo.root, PLAN, { tickets: [193] }, { exec: ghAnswering({ code: 1, stdout: '', stderr: `HTTP 401 for ${TOKEN}\nsecond line` }) }))
    expect(why?.split(': ')[0]).toBe('GH_EXIT_1')
    expect(why).toContain(REDACTED)
    expect(why).not.toContain(TOKEN)
    expect(why).not.toContain('second')
  })

  it('a long gh error line is cut to TICKET_FAILURE_DETAIL_MAX_CHARS in the refusal', async () => {
    const repo = repoWith()
    const why = refusalWhy(await preflightAndHydrate(repo.root, PLAN, { tickets: [193] }, { exec: ghAnswering({ code: 1, stdout: '', stderr: 'e'.repeat(5_000) }) }))
    expect(why?.length).toBe('GH_EXIT_1: '.length + TICKET_FAILURE_DETAIL_MAX_CHARS + 1)
    expect(why?.endsWith(`${'e'.repeat(50)}…`)).toBe(true)
  })

  it('an answer over TICKET_FETCH_MAX_BYTES is refused GH_ANSWER_TOO_LARGE, in wording that names no other caller', async () => {
    const repo = repoWith()
    const body = 'x'.repeat(TICKET_FETCH_MAX_BYTES + 10)
    const why = refusalWhy(await preflightAndHydrate(repo.root, PLAN, { tickets: [193] }, { exec: fakeGh('Huge', body) }))
    expect(why?.split(': ')[0]).toBe('GH_ANSWER_TOO_LARGE')
    expect(why).toContain(String(TICKET_FETCH_MAX_BYTES))
    expect(why).not.toContain('import')
  })

  it('an answer that is not JSON is refused for the same reason as JSON that is no issue', async () => {
    const notJson = refusalWhy(await preflightAndHydrate(repoWith().root, PLAN, { tickets: [193] }, { exec: ghAnswering({ code: 0, stdout: '{"title": "cut', stderr: '' }) }))
    const noIssue = refusalWhy(await preflightAndHydrate(repoWith().root, PLAN, { tickets: [193] }, { exec: ghAnswering({ code: 0, stdout: '{"number": 193}', stderr: '' }) }))
    expect(noIssue).toMatch(/\S/)
    expect(notJson).toBe(noIssue)
  })

  it('a body without secrets is stored byte for byte', async () => {
    const repo = repoWith()
    const body = 'The handler returns "200" for a\\path and {"json": true}.\nNo secrets here.'
    const result = await preflightAndHydrate(repo.root, PLAN, { tickets: [193] }, { exec: fakeGh('Plain body', body) })
    expect(result.ok).toBe(true)
    expect(readFileSync(join(repo.root, ...ticketFileRel('secret-body', 193).split('/')), 'utf8')).toBe(body)
  })
})
