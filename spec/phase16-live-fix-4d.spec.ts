// FIX-LIVE-4d (judge 4c MJ-A): a one-way door resolves only on a pinning row that RAN at the resolving
// task. Chain T1 -> T2 -> T3: T2's repair lowers the inherited row to bounded and adds a fabricated
// `pass exhaustive` row pinning src/quota.ts that T2 re-defers to T3 (it covers T3's file), so it never
// runs at T2. The door must not count it: T2 fails ONE_WAY_DOOR_UNPROVEN and is never merged.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SLOW, writeText } from './engine-fixtures'
import { cleanupTemp, forbidNetwork } from './helpers'
import { LIVE, ledgerOf, packetDone, replay } from './seam-live-replay'
import type { Repair } from './seam-live-replay'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())
const base = LIVE.packets[0] as { spec_card: Record<string, unknown> }
const t3 = { ...(base as Record<string, unknown>), task_id: 'T3', depends_on: ['T2'], edit_targets: ['src/report.ts', 'test/report.test.ts'], satisfies_outcomes: [], produces_proofs: [], spec_card: { ...base.spec_card, seam_contract: { upstream_files: ['src/dispatcher.ts'], invariant: 'dispatch(used, limit) returns Dispatch' } } }
const fakeRow: Repair = req => {
  const path = join(req.cwd, 'verify/ledger.tsv')
  let text = readFileSync(path, 'utf8')
  const row = text.split('\n')[1] as string
  text = text.replace(/\tblock\t\w+\t/, '\tblock\tbounded\t')
  const second = row.replace(/^quota-block\tblock\t\w+\t\w+\t/, 'quota-fake\tblock\texhaustive\tpass\t').replace('src/dispatcher.ts,src/quota.ts', 'src/quota.ts,src/report.ts')
  writeText(path, `${text.trimEnd()}\n${second}\n`)
  return packetDone(req, ['verify/ledger.tsv'])
}

describe('FIX-LIVE-4d: a door never resolves on a pinning row that did not run', () => {
  it('a fabricated, re-deferred pass row cannot prove T2\'s door: ONE_WAY_DOOR_UNPROVEN, no PASS recorded', { timeout: SLOW * 10 }, async () => {
    const { repo, run } = await replay({ packets: [...LIVE.packets, t3], repair: fakeRow })
    expect(run.result.status).toBe('FAILED')
    expect(run.result.reason).toMatch(/ONE_WAY_DOOR_UNPROVEN/)
    expect(run.result.reason).toMatch(/quota-fake/)
    const led = ledgerOf(repo.root)
    expect(JSON.stringify(led)).not.toMatch(/one-way:src\/quota\.ts[^}]*"PASS"[^}]*quota-fake/)
  })
})
