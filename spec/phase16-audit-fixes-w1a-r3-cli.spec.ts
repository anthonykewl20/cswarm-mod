// W1-A r3 (F30): a plain object thrown inside the CLI's health checks prints its fields, never [object Object].
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs')>()
  return {
    ...original,
    readFileSync: ((path: unknown, ...rest: unknown[]) => {
      if (typeof path === 'string' && path.endsWith('budget-policy.json')) throw { code: 'EPLAIN', hint: 'policy' }
      if (typeof path === 'string' && /claude-agent-sdk[\\/].*package\.json$/.test(path)) throw { code: 'EPLAIN', hint: 'sdk' }
      return (original.readFileSync as (...args: unknown[]) => unknown)(path, ...rest)
    }) as typeof original.readFileSync,
  }
})

import { main } from '../supervisor/cli'

afterEach(() => vi.restoreAllMocks())

describe('F30 · cli.ts health check with a thrown plain object', () => {
  it('prints the object as JSON, never [object Object]', async () => {
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => ((out += chunk), true)) as never)
    expect(await main(['--health'])).toBe(1)
    const detail = (JSON.parse(out) as { checks: { budgetPolicy: { detail: string } } }).checks.budgetPolicy.detail
    expect(detail).toContain('{"code":"EPLAIN","hint":"policy"}')
    expect(detail).not.toContain('[object Object]')
  })

  it('W1-A r4 F34 Q8: the SDK check prints a thrown plain object as JSON too', async () => {
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => ((out += chunk), true)) as never)
    expect(await main(['--health'])).toBe(1)
    const detail = (JSON.parse(out) as { checks: { sdk: { detail: string } } }).checks.sdk.detail
    expect(detail).toBe('SDK not resolvable: {"code":"EPLAIN","hint":"sdk"}')
  })
})
