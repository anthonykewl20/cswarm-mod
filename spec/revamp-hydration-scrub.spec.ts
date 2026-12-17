// v0.2 E7.6 (#193): propose_mission's ticket hydration parses gh's JSON answer before it scrubs it.
// A secret rule run over the raw JSON text ate the quotes and escapes around a secret-like string,
// so a ticket whose body held `API_KEY="x"` (or an unterminated private key) was refused as a
// fetch failure although gh answered fine. Now it hydrates, and what is stored is redacted.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import type { GhExec } from '../supervisor/gh-read'
import { contextFileRel, preflightAndHydrate, ticketFileRel } from '../supervisor/preflight'
import { REDACTED } from '../supervisor/scrub'
import { repoWith } from './engine-fixtures'

/** A fake `gh` whose issue view answers `body` for every number, as real gh JSON. */
function fakeGh(title: string, body: string): GhExec {
  return async (file, args) => {
    if (file === 'git') return { code: 0, stdout: 'git@github.com:acme/app.git\n', stderr: '' }
    if (args[0] === 'issue' && args[1] === 'view') return { code: 0, stdout: JSON.stringify({ number: Number(args[2]), title, state: 'OPEN', labels: [{ name: 'bug' }], body }), stderr: '' }
    return { code: 0, stdout: '[]', stderr: '' }
  }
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

  it('a body without secrets is stored byte for byte', async () => {
    const repo = repoWith()
    const body = 'The handler returns "200" for a\\path and {"json": true}.\nNo secrets here.'
    const result = await preflightAndHydrate(repo.root, PLAN, { tickets: [193] }, { exec: fakeGh('Plain body', body) })
    expect(result.ok).toBe(true)
    expect(readFileSync(join(repo.root, ...ticketFileRel('secret-body', 193).split('/')), 'utf8')).toBe(body)
  })
})
