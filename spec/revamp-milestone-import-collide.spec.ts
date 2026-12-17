// v0.2 E8.11 (#198): `milestone import` writes bodies to `.swarm/milestones/<id>/tickets`, the same
// directory propose_mission's hydration keeps a mission's bodies in. An id holding a mission's store
// (a `tickets` folder and no milestone log with MILESTONE_CREATED) is refused before any gh query or
// write (MILESTONE_IMPORT_ID_TAKEN, class PREREQUISITE); re-importing a real milestone still works.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { ErrorClass } from '../shared/errors'
import { main } from '../supervisor/cli'
import type { GhExec } from '../supervisor/gh-read'
import { importMilestone } from '../supervisor/milestone/import'
import { loadMilestone } from '../supervisor/milestone/model'
import { preflightAndHydrate, ticketFileRel, ticketStoreRel } from '../supervisor/preflight'
import { repoWith } from './engine-fixtures'
import { cleanupTemp, expectFailure, forbidNetwork } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)
afterEach(() => {
  vi.restoreAllMocks()
})

/** A fake gh: issue #n's body is `bodies[n]`, no sub-issues, no blockers. Every argv it sees is kept. */
function fakeGh(bodies: Record<number, string>): { exec: GhExec; calls: string[][] } {
  const calls: string[][] = []
  const exec: GhExec = async (file, args) => {
    calls.push([file, ...args])
    if (file === 'git') return { code: 0, stdout: 'git@github.com:acme/app.git\n', stderr: '' }
    if (args[0] === 'issue' && args[1] === 'view') {
      const n = Number(args[2])
      return { code: 0, stdout: JSON.stringify({ number: n, title: `Ticket ${n}`, state: 'OPEN', labels: [], body: bodies[n] ?? '', url: `https://github.com/acme/app/issues/${n}` }), stderr: '' }
    }
    if (args[0] === 'api') return { code: 0, stdout: '[[]]', stderr: '' }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }
  return { exec, calls }
}

/** Every file under `dir` (recursive), path -> bytes. */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()) {
    try {
      out.set(name, readFileSync(join(dir, name)).toString('base64'))
    } catch {
      // A directory.
    }
  }
  return out
}

/** A mission's ticket store as propose_mission's hydration leaves it (the real hydration, fake gh). */
async function hydratedMission(root: string, id: string, bodies: Record<number, string>): Promise<string> {
  const plan = { id, goal: 'Implement the batch', files: ['src/index.ts'], checks: ['the handler works'], verify: ['true'] }
  const result = await preflightAndHydrate(root, plan, { tickets: Object.keys(bodies).map(Number) }, { exec: fakeGh(bodies).exec })
  expect(result.ok).toBe(true)
  return join(root, '.swarm', 'milestones', id)
}

describe('E8.11 · milestone import never merges into a mission\'s ticket store (#198)', () => {
  it('an id holding a mission\'s store is refused before any gh call, and every mission file is byte-identical', async () => {
    const repo = repoWith()
    const dir = await hydratedMission(repo.root, 'batch-1', { 1: 'mission body one', 2: 'mission body two' })
    expect(readdirSync(join(repo.root, ...ticketStoreRel('batch-1').split('/'))).sort()).toEqual(['1.md', '2.md'])
    const before = snapshot(dir)
    const gh = fakeGh({ 1: 'milestone body one', 3: 'milestone body three' })

    await expectFailure(importMilestone({ repoRoot: repo.root, repo: 'acme/app', source: { kind: 'issues', numbers: [1, 3] }, id: 'batch-1', exec: gh.exec }), 'MILESTONE_IMPORT_ID_TAKEN', ErrorClass.PREREQUISITE)

    expect(gh.calls).toEqual([])
    expect(snapshot(dir)).toEqual(before)
    expect(loadMilestone(dir)).toBeNull()
  })

  it('the CLI surfaces the refusal as its code, exit 1, with no gh call', async () => {
    const repo = repoWith()
    const dir = await hydratedMission(repo.root, 'batch-2', { 4: 'mission body four' })
    const before = snapshot(dir)
    const gh = fakeGh({ 4: 'milestone body four' })
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => ((out += chunk), true)) as never)
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never)

    const code = await main(['milestone', 'import', '--repo', repo.root, '--issues', '4', '--id', 'batch-2', '--gh-repo', 'acme/app'], { ghExec: gh.exec })

    const json = JSON.parse(out.trim().split('\n').at(-1) as string) as { ok: boolean; error?: { code?: string; message?: string } }
    expect([code, json.ok, json.error?.code]).toEqual([1, false, 'MILESTONE_IMPORT_ID_TAKEN'])
    expect(json.error?.message).toContain('--id')
    expect(gh.calls).toEqual([])
    expect(snapshot(dir)).toEqual(before)
  })

  it('a path whose log cannot be read is refused (fail closed) and left untouched', async () => {
    const repo = repoWith()
    // `.swarm/milestones/m4` is a regular file: the log reader's open fails.
    const path = join(repo.root, '.swarm', 'milestones', 'm4')
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, 'placeholder\n')
    const gh = fakeGh({ 9: 'body nine' })

    await expectFailure(importMilestone({ repoRoot: repo.root, repo: 'acme/app', source: { kind: 'issues', numbers: [9] }, id: 'm4', exec: gh.exec }), 'MILESTONE_IMPORT_ID_TAKEN', ErrorClass.PREREQUISITE)

    expect(gh.calls).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe('placeholder\n')
  })

  it('a mission store landing during the gh queries is caught by the recheck before the first write', async () => {
    const repo = repoWith()
    const dir = join(repo.root, '.swarm', 'milestones', 'race')
    const stored = join(repo.root, ...ticketFileRel('race', 1).split('/'))
    const gh = fakeGh({ 1: 'milestone body one' })
    // A hydration racing the import: the mission's store appears on the import's first gh call.
    const racing: GhExec = async (file, args, options) => {
      if (gh.calls.length === 0) {
        mkdirSync(join(stored, '..'), { recursive: true })
        writeFileSync(stored, 'mission body one')
      }
      return gh.exec(file, args, options)
    }

    await expectFailure(importMilestone({ repoRoot: repo.root, repo: 'acme/app', source: { kind: 'issues', numbers: [1] }, id: 'race', exec: racing }), 'MILESTONE_IMPORT_ID_TAKEN', ErrorClass.PREREQUISITE)

    expect(gh.calls.length).toBeGreaterThan(0)
    expect(loadMilestone(dir)).toBeNull()
    expect([...snapshot(dir).keys()]).toEqual(['tickets/1.md'])
    expect(readFileSync(stored, 'utf8')).toBe('mission body one')
  })

  it('beside a refused mission store, a real milestone still re-imports and reports exactly the changed ticket', async () => {
    const repo = repoWith()
    const missionDir = await hydratedMission(repo.root, 'batch-3', { 5: 'mission body five' })
    const missionBefore = snapshot(missionDir)
    const first = await importMilestone({ repoRoot: repo.root, repo: 'acme/app', source: { kind: 'issues', numbers: [5, 6] }, id: 'm1', exec: fakeGh({ 5: 'five v1', 6: 'six v1' }).exec })
    expect(first.added).toEqual([5, 6])

    // The milestone's own `tickets` folder exists now: a re-import is not a collision.
    const again = await importMilestone({ repoRoot: repo.root, repo: 'acme/app', source: { kind: 'issues', numbers: [5, 6] }, id: 'm1', exec: fakeGh({ 5: 'five v2', 6: 'six v1' }).exec })
    expect([again.added, again.changed, again.unchanged]).toEqual([[], [{ number: 5, fields: ['body'] }], 1])
    expect(readFileSync(join(repo.root, ...ticketFileRel('m1', 5).split('/')), 'utf8')).toBe('five v2')

    await expectFailure(importMilestone({ repoRoot: repo.root, repo: 'acme/app', source: { kind: 'issues', numbers: [5] }, id: 'batch-3', exec: fakeGh({ 5: 'five v2' }).exec }), 'MILESTONE_IMPORT_ID_TAKEN', ErrorClass.PREREQUISITE)
    expect(snapshot(missionDir)).toEqual(missionBefore)
  })
})
