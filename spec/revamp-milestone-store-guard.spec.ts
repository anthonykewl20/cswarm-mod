// v0.2 E8.10 (#191): propose_mission's ticket hydration replaces `.swarm/milestones/<id>/tickets`,
// the same directory `supervisor-cli milestone import` keeps an imported milestone's bodies in. A
// mission whose id is an imported milestone's is now refused (PREFLIGHT_MILESTONE_ID_TAKEN, class
// PREREQUISITE) before anything is fetched or deleted; a mission re-planned under its own id still
// replaces its earlier store.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ErrorClass, classOfCode } from '../shared/errors'
import { PREFLIGHT_GUIDANCE, formatPreflightRefusal } from '../shared/preflight'
import type { GhExec } from '../supervisor/gh-read'
import { openEventLog } from '../supervisor/kernel/log'
import { openMilestoneStore } from '../supervisor/milestone/model'
import { preflightAndHydrate, ticketFileRel, ticketStoreRel } from '../supervisor/preflight'
import { repoWith } from './engine-fixtures'

/** A fake `gh` answering issue #n with body `body-<n>`; it counts the issue views it served. */
function countingGh(): { exec: GhExec; views: number[] } {
  const views: number[] = []
  const exec: GhExec = async (file, args) => {
    if (file === 'git') return { code: 0, stdout: 'git@github.com:acme/app.git\n', stderr: '' }
    if (args[0] === 'issue' && args[1] === 'view') {
      const n = Number(args[2])
      views.push(n)
      return { code: 0, stdout: JSON.stringify({ number: n, title: `Ticket ${n}`, state: 'OPEN', labels: [], body: `body-${n}` }), stderr: '' }
    }
    return { code: 0, stdout: '[]', stderr: '' }
  }
  return { exec, views }
}

const plan = (id: string) => ({ id, goal: 'Implement the batch', files: ['src/index.ts'], checks: ['the handler works'], verify: ['true'] })

/** Every file under `dir` (recursive), path -> bytes. */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()) {
    const abs = join(dir, name)
    try {
      out.set(name, readFileSync(abs).toString('base64'))
    } catch {
      // A directory.
    }
  }
  return out
}

/** An imported milestone as `milestone import` leaves it: the kernel log and one body per ticket. */
function importMilestone(root: string, id: string, bodies: Record<number, string>): string {
  const dir = join(root, '.swarm', 'milestones', id)
  const store = openMilestoneStore(dir, { runId: `milestone-import-${id}` })
  try {
    store.create(id, 'Imported milestone')
    for (const [n, body] of Object.entries(bodies)) {
      const rel = ticketFileRel(id, Number(n))
      mkdirSync(join(root, ...ticketStoreRel(id).split('/')), { recursive: true })
      writeFileSync(join(root, ...rel.split('/')), body)
      store.importTicket({ number: Number(n), title: `Ticket ${n}`, url: `https://github.com/acme/app/issues/${n}`, body_path: rel })
    }
  } finally {
    store.close()
  }
  return dir
}

describe('E8.10 · hydration never wipes an imported milestone\'s ticket store (#191)', () => {
  it('a mission named after an imported milestone is refused before any fetch, and the milestone is byte-identical', async () => {
    const repo = repoWith()
    const dir = importMilestone(repo.root, 'm1', { 7: 'milestone body seven\n  kept  é', 8: 'milestone body eight' })
    const before = snapshot(dir)
    const gh = countingGh()

    const result = await preflightAndHydrate(repo.root, plan('m1'), { tickets: [7] }, { exec: gh.exec })

    expect(result.ok).toBe(false)
    expect(result.failures?.map(failure => failure.code)).toEqual(['PREFLIGHT_MILESTONE_ID_TAKEN'])
    expect(gh.views).toEqual([])
    expect(snapshot(dir)).toEqual(before)
    expect(result.failures?.[0]?.detail).toMatch(/imported milestone's/)
  })

  it('an id whose milestone path cannot be read is refused (fail closed), with its own detail, and the path is untouched', async () => {
    const repo = repoWith()
    // `.swarm/milestones/m4` is a regular file: the log reader's open fails ENOTDIR (IO_ERROR).
    const path = join(repo.root, '.swarm', 'milestones', 'm4')
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, 'placeholder\n')
    const gh = countingGh()

    const result = await preflightAndHydrate(repo.root, plan('m4'), { tickets: [9] }, { exec: gh.exec })

    expect(result.failures?.map(failure => failure.code)).toEqual(['PREFLIGHT_MILESTONE_ID_TAKEN'])
    expect(result.failures?.[0]?.detail).toMatch(/could not be read/)
    expect(gh.views).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe('placeholder\n')
  })

  it('a ticketless mission under a milestone id is refused too: it would also clear the store', async () => {
    const repo = repoWith()
    const dir = importMilestone(repo.root, 'm2', { 3: 'three' })
    const before = snapshot(dir)

    const result = await preflightAndHydrate(repo.root, plan('m2'), {}, { exec: countingGh().exec })

    expect(result.failures?.map(failure => failure.code)).toEqual(['PREFLIGHT_MILESTONE_ID_TAKEN'])
    expect(snapshot(dir)).toEqual(before)
  })

  it('the refusal surfaces through the propose_mission refusal format and is a PREREQUISITE the user resolves', async () => {
    const repo = repoWith()
    importMilestone(repo.root, 'm3', { 1: 'one' })
    const result = await preflightAndHydrate(repo.root, plan('m3'), { tickets: [1] }, { exec: countingGh().exec })
    const refusal = formatPreflightRefusal(result.failures ?? [])

    expect(refusal.details.map(line => line.split(':')[0])).toEqual(['PREFLIGHT_MILESTONE_ID_TAKEN', 'Next (PREFLIGHT_MILESTONE_ID_TAKEN)'])
    expect(PREFLIGHT_GUIDANCE.PREFLIGHT_MILESTONE_ID_TAKEN).toMatch(/another mission/)
    expect(classOfCode('PREFLIGHT_MILESTONE_ID_TAKEN')).toBe(ErrorClass.PREREQUISITE)
  })

  it('a mission re-planned under its own id still replaces its earlier store', async () => {
    const repo = repoWith()
    const gh = countingGh()
    expect((await preflightAndHydrate(repo.root, plan('batch-1'), { tickets: [1, 2] }, { exec: gh.exec })).ok).toBe(true)
    expect(readFileSync(join(repo.root, ...ticketFileRel('batch-1', 1).split('/')), 'utf8')).toBe('body-1')

    expect((await preflightAndHydrate(repo.root, plan('batch-1'), { tickets: [2, 3] }, { exec: gh.exec })).ok).toBe(true)
    expect(existsSync(join(repo.root, ...ticketFileRel('batch-1', 1).split('/')))).toBe(false)
    expect(readdirSync(join(repo.root, ...ticketStoreRel('batch-1').split('/'))).sort()).toEqual(['2.md', '3.md'])
  })

  it.each([
    { kind: 'an empty events.jsonl', log: '' },
    { kind: 'a malformed events.jsonl', log: 'not json\n{"kind":"MILESTONE_CREATED"\n' },
    { kind: 'a well-formed log with no MILESTONE_CREATED', log: undefined },
  ])('$kind beside a mission store is no milestone: the store is still replaced', async ({ log }) => {
    const repo = repoWith()
    const gh = countingGh()
    expect((await preflightAndHydrate(repo.root, plan('batch-2'), { tickets: [4] }, { exec: gh.exec })).ok).toBe(true)
    const dir = join(repo.root, '.swarm', 'milestones', 'batch-2')
    if (log !== undefined) writeFileSync(join(dir, 'events.jsonl'), log)
    else {
      const other = openEventLog(dir, { runId: 'other' })
      other.append({ kind: 'RUN_NOTE', key: 'note:1', data: { note: 'x' } })
      other.close()
    }

    const result = await preflightAndHydrate(repo.root, plan('batch-2'), { tickets: [5] }, { exec: gh.exec })

    expect(result.failures ?? []).toEqual([])
    expect(readdirSync(join(repo.root, ...ticketStoreRel('batch-2').split('/')))).toEqual(['5.md'])
  })
})
