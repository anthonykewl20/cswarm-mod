// capturePartialDiff stages into a copy of the worktree's index. Git trusts a cached stat only when the
// entry is older than the index file itself ("racily clean" otherwise, and then it compares content).
// A plain copy gets a fresh mtime, so an edit made in the same second the index was written (same size,
// same mtime second) looked clean and was dropped from the partial diff. The copy must keep the source
// index's timestamps.
import { utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { capturePartialDiff } from '../supervisor/worktree-manager'
import { cleanupTemp, tempRepo } from './helpers'

afterAll(cleanupTemp)

describe('capturePartialDiff and racily-clean index entries', () => {
  it.each([
    ['at the start of a second', 0],
    ['in the last half-millisecond of a second', 0.9998],
  ])('keeps a same-size edit made in the second the index was written (%s)', async (_, fraction) => {
    const repo = tempRepo()
    repo.write('src/a.ts', 'export const a = 1\n')
    const base = repo.commit('src')
    // ctime cannot be set back; without this git would see the edit through ctime alone.
    repo.git('config', 'core.trustctime', 'false')

    // Back-date the file and the index to the same second: the index entry is racily clean.
    const path = join(repo.root, 'src/a.ts')
    const past = new Date(Math.floor(Date.now() / 1000) * 1000 - 100_000)
    utimesSync(path, past, past)
    repo.git('update-index', '--refresh')
    writeFileSync(path, 'export const a = 3\n')
    utimesSync(path, past, past)
    // A Date carries only milliseconds: a fraction past .9995 must not round into the next second.
    utimesSync(join(repo.root, '.git', 'index'), past.getTime() / 1000 + fraction, past.getTime() / 1000 + fraction)

    // Git itself sees the edit through the racy check on the original index.
    expect(repo.git('--no-optional-locks', 'status', '--porcelain', '--', 'src/a.ts')).toBe('M src/a.ts')

    const diff = await capturePartialDiff(repo.root, 'racy', repo.root, base)
    expect(diff.hasChanges).toBe(true)
  })
})
