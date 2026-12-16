// #97 (v0.2 E12.8, design §3.13): tests assert behaviour, not prose. The spec helpers assert a
// failure by its code and class, a run by its events, a CLI by its JSON error code, and wording
// only by the identifiers it names; review:check flags a test file whose prose-pinning assertions
// grow past its baseline. No model, no network.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ErrorClass } from '../shared/errors'
import {
  PROSE_PIN_BASELINE_FILE,
  PROSE_PIN_THRESHOLD,
  PROSE_PIN_WAIVER,
  isProseLiteral,
  proseAssertionsOf,
  proseBaselineOf,
  scanProsePins,
  staticAudit,
} from '../supervisor/code-review-check'
import { CswarmError } from '../supervisor/support'
import { PLUGIN_ROOT, cleanupTemp, expectCliFailure, expectEvent, expectFailure, expectNames, failureOf, forbidNetwork } from './helpers'
import type { CliRun } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const ROW = 'Prose-pinning asserts within baseline'
const rejected = (code: string) => Promise.reject(new CswarmError(code, 'some words that may change'))
/** A matcher call as source text, built so this file's own source holds no matcher-literal pair. */
const call = (matcher: string, literal: string) => `expect(a).${matcher}(${literal})`
const cli = (code: number, json: Record<string, unknown>): CliRun => ({ code, stdout: JSON.stringify(json), stderr: '', json })

describe('a prose literal is three or more words; codes, paths and identifiers are not', () => {
  it('classes string and regex literals', () => {
    expect(['ABORT_REFUSED', 'src/a.ts', '/swarm-reset', "'NEEDS_USER'", 'run 1'].map(text => isProseLiteral(`'${text}'`))).toEqual([false, false, false, false, false])
    expect(isProseLiteral("'/swarm-reset archives it'")).toBe(true)
    expect(isProseLiteral('`Mission outcome: <b>DONE</b>`')).toBe(true)
    expect(isProseLiteral('/^Not aborted: mission/')).toBe(true)
    expect(isProseLiteral('/already\\sstopped\\s+BLOCKED/i')).toBe(true)
    expect(isProseLiteral('/^[0-9a-f]{64}$/')).toBe(false)
  })

  it('counts a matcher compared with a prose literal, and nothing else', () => {
    const text = [
      call('toContain', "'the run was refused'"),
      call('toMatchObject', "{ code: 'ABORT_REFUSED' }"),
      call('toBe', "'DONE'"),
      call('not.toMatch', '/never shown to anyone/'),
      `// ${call('toContain', "'a comment is not an assertion'")}`,
      call('toContain', 'hint'),
      call('toEqual', `expect.${'string'}Containing("answer its question")`),
      `${call('toContain', "'the waived user-facing line'")} // ${PROSE_PIN_WAIVER} the exact wording is the contract`,
      `// ${PROSE_PIN_WAIVER} the line below is waived too`,
      call('toContain', "'the line after a waiver'"),
      call('toContain', "'the line two below a waiver'"),
    ].join('\n')
    expect(proseAssertionsOf(text)).toEqual([
      { line: 1, literal: "'the run was refused'" },
      { line: 4, literal: '/never shown to anyone/' },
      { line: 7, literal: '"answer its question"' },
      { line: 11, literal: "'the line two below a waiver'" },
    ])
  })
})

describe('review:check flags a test file whose prose pins grow past its baseline', () => {
  const pins = (count: number) => Array.from({ length: count }, (_, index) => call('toContain', `'pinned prose line ${index}'`)).join('\n')

  it('a baselined file holds exactly its count; a new file may hold up to the threshold; a stale entry is flagged', () => {
    const files = new Map([
      ['spec/old.spec.ts', pins(5)],
      ['spec/grown.spec.ts', pins(6)],
      ['spec/shrunk.spec.ts', pins(3)],
      ['spec/cleared.spec.ts', pins(0)],
      ['spec/small.spec.ts', pins(1)],
      ['spec/new.spec.ts', pins(PROSE_PIN_THRESHOLD)],
      ['spec/new-over.spec.ts', pins(PROSE_PIN_THRESHOLD + 1)],
    ])
    const baseline = { 'spec/old.spec.ts': 5, 'spec/grown.spec.ts': 5, 'spec/shrunk.spec.ts': 5, 'spec/cleared.spec.ts': 2, 'spec/small.spec.ts': 0, 'spec/gone.spec.ts': 4 }
    const findings = scanProsePins(files, baseline)
    expect(findings.map(item => [item.check, item.file, item.line])).toEqual([
      ['prose-pins', 'spec/grown.spec.ts', 6],
      ['prose-pins', 'spec/shrunk.spec.ts', 1],
      ['prose-pins', 'spec/cleared.spec.ts', 1],
      ['prose-pins', 'spec/small.spec.ts', 1],
      ['prose-pins', 'spec/new-over.spec.ts', PROSE_PIN_THRESHOLD + 1],
      ['prose-pins', PROSE_PIN_BASELINE_FILE, 1],
    ])
    // The fix each finding names: lower the entry, remove it, or drop the stale one.
    expectNames(findings[1]?.message ?? '', PROSE_PIN_BASELINE_FILE, 'spec/shrunk.spec.ts', '3')
    expectNames(findings[2]?.message ?? '', PROSE_PIN_BASELINE_FILE, 'spec/cleared.spec.ts')
    expectNames(findings[5]?.message ?? '', 'spec/gone.spec.ts')
  })

  it('a malformed baseline is a finding, and a valid one is read as file -> count', () => {
    expect(proseBaselineOf('{').findings.map(item => [item.check, item.file])).toEqual([['prose-pins', PROSE_PIN_BASELINE_FILE]])
    expect(proseBaselineOf('{"spec/a.spec.ts": -1}').findings).toHaveLength(1)
    expect(proseBaselineOf('[]').findings).toHaveLength(1)
    expect(proseBaselineOf('{"spec/a.spec.ts": 3}')).toEqual({ baseline: { 'spec/a.spec.ts': 3 }, findings: [] })
  })

  it('the repository passes the row, and the migrated specs hold no prose pins', () => {
    expect(staticAudit(PLUGIN_ROOT).rows.find(row => row.label === ROW)?.findings).toEqual([])
    for (const file of ['spec/status-table.spec.ts', 'spec/test-hygiene.spec.ts']) {
      expect(proseAssertionsOf(readFileSync(join(PLUGIN_ROOT, file), 'utf8')), file).toEqual([])
    }
  })
})

describe('the behaviour helpers assert codes, classes and events', () => {
  it('expectFailure passes on the code and class, and fails on another code, another class or no failure', async () => {
    const error = await expectFailure(rejected('ABORT_REFUSED'), 'ABORT_REFUSED', ErrorClass.PREREQUISITE)
    expect(error).toBeInstanceOf(CswarmError)
    await expectFailure(() => {
      throw new CswarmError('INVARIANT', 'x')
    }, 'INVARIANT', ErrorClass.INVARIANT)
    await expect(expectFailure(rejected('ABORT_REFUSED'), 'ABORTED', ErrorClass.PREREQUISITE)).rejects.toMatchObject({ name: 'AssertionError' })
    await expect(expectFailure(rejected('ABORT_REFUSED'), 'ABORT_REFUSED', ErrorClass.TRANSIENT)).rejects.toMatchObject({ name: 'AssertionError' })
    await expect(expectFailure(Promise.resolve('fine'), 'ABORT_REFUSED', ErrorClass.PREREQUISITE)).rejects.toMatchObject({ name: 'AssertionError' })
    await expect(failureOf(() => 'fine')).rejects.toMatchObject({ name: 'AssertionError' })
  })

  it('expectCliFailure needs a non-zero exit and the JSON error code', () => {
    expectCliFailure(cli(1, { ok: false, error: { code: 'ABORT_REFUSED', message: 'x' } }), 'ABORT_REFUSED')
    expect(() => expectCliFailure(cli(0, { ok: false, error: { code: 'ABORT_REFUSED' } }), 'ABORT_REFUSED')).toThrow(expect.objectContaining({ name: 'AssertionError' }))
    expect(() => expectCliFailure(cli(1, { ok: false, error: { code: 'OTHER' } }), 'ABORT_REFUSED')).toThrow(expect.objectContaining({ name: 'AssertionError' }))
  })

  it('expectEvent returns the first event of the type whose fields match', () => {
    const events = [
      { type: 'PROGRESS', task_id: 'T1' },
      { type: 'BLOCKED', task_id: 'T1', reason: 'x' },
      { type: 'BLOCKED', task_id: 'T2', reason: 'y' },
    ]
    expect(expectEvent(events, 'BLOCKED', { task_id: 'T2' })).toBe(events[2])
    expect(expectEvent(events, 'BLOCKED')).toBe(events[1])
    expect(() => expectEvent(events, 'DONE')).toThrow(expect.objectContaining({ name: 'AssertionError' }))
    expect(() => expectEvent(events, 'PROGRESS', { task_id: 'T2' })).toThrow(expect.objectContaining({ name: 'AssertionError' }))
  })

  it('expectNames checks identifiers and refuses prose', () => {
    expectNames('use /swarm-reset on BLOCKED', '/swarm-reset', 'BLOCKED')
    expect(() => expectNames('use /swarm-reset', '/swarm-status')).toThrow(expect.objectContaining({ name: 'AssertionError' }))
    expect(() => expectNames('use /swarm-reset', 'use /swarm-reset')).toThrow(expect.objectContaining({ name: 'Error' }))
  })
})
