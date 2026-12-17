// v0.2 E2.18 (#243) · the tolerant read of #14 / #206 for the proof ledger (`.swarm/proof-ledger.json`).
//
// A ledger holding a field this version does not know (at the top, in `entries[]` or in another
// array) loads without it: the field is dropped, never written back, said once on stderr, and
// doctor WARNs naming it. A genuinely invalid value is still refused (the ledger is started afresh).

import { readFileSync, writeFileSync } from 'node:fs'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { checkProofLedger, runDoctor } from '../supervisor/doctor'
import { emptyProofLedger, loadProofLedger, proofLedgerErrors, proofLedgerPath, readProofLedgerValue, saveProofLedger } from '../supervisor/proof-ledger'
import type { ProofLedger } from '../supervisor/proof-ledger'
import { cleanupTemp, expectNames, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

afterEach(() => {
  vi.restoreAllMocks()
  cleanupTemp()
})

const ANCHOR = 'a'.repeat(64)

/** A valid ledger with one row in entries, waivers and task_checks (with mutants). */
function ledgerOf(missionId: string): ProofLedger {
  const ledger = emptyProofLedger(missionId, ANCHOR)
  ledger.entries.push({
    proof_id: 'PR-1',
    command_sha256: 'b'.repeat(64),
    status: 'VERIFIED',
    covered_tree_or_files_hash: `files:${'c'.repeat(64)}`,
    last_verified_wave: 1,
    exit_code: 0,
    duration_ms: 5,
    log_path: '.swarm/proofs/PR-1.log',
  })
  ledger.waivers.push({ scope_id: 'T1', gate: 'wiring', reason: 'wiring_task' })
  ledger.task_checks = [{ task_id: 'T1', assurance_level: 'sampled', files: ['src/a.js'], red_on_base: true, mutants_killed: 1, mutants: { killed: 1, tested: 1, total_sites: 2, self_healed: false } }]
  return ledger
}

type Raw = Record<string, unknown> & { entries: Record<string, unknown>[]; waivers: Record<string, unknown>[]; task_checks: (Record<string, unknown> & { mutants: Record<string, unknown> })[] }

/** The saved ledger with a field this version does not know at the top, in entries[0], waivers[0] and task_checks[0].mutants. */
function savedWithUnknownFields(repo: TempRepo, edit: (raw: Raw) => void = () => {}): void {
  saveProofLedger(repo.root, ledgerOf('m'))
  const raw = JSON.parse(readFileSync(proofLedgerPath(repo.root), 'utf8')) as Raw
  raw.future_top = 1
  raw.entries[0]!.future_entry = 'x'
  raw.waivers[0]!.future_waiver = true
  raw.task_checks[0]!.mutants.future_mutant = 2
  edit(raw)
  writeFileSync(proofLedgerPath(repo.root), `${JSON.stringify(raw)}\n`)
}

const DROPPED = ['$.future_top', '$.entries[0].future_entry', '$.waivers[0].future_waiver', '$.task_checks[0].mutants.future_mutant']

describe('proof ledger: an unknown field is dropped and reported (#243)', () => {
  it('loads every row without the unknown fields, says each once on stderr, and the next save does not write them back', () => {
    const repo = tempRepo()
    savedWithUnknownFields(repo)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    const loaded = loadProofLedger(repo.root, 'm', ANCHOR)
    expect(loaded).toEqual(ledgerOf('m'))
    loadProofLedger(repo.root, 'm', ANCHOR)
    const notes = stderr.mock.calls.map(call => String(call[0]))
    for (const field of DROPPED) expect(notes.filter(line => line.includes(` ${field},`)), field).toHaveLength(1)

    saveProofLedger(repo.root, loaded)
    const written = readFileSync(proofLedgerPath(repo.root), 'utf8')
    for (const name of ['future_top', 'future_entry', 'future_waiver', 'future_mutant']) expect(written, name).not.toContain(name)
  })

  it('readProofLedgerValue names every dropped path and leaves its input unchanged', () => {
    const repo = tempRepo()
    savedWithUnknownFields(repo)
    const raw = JSON.parse(readFileSync(proofLedgerPath(repo.root), 'utf8')) as Raw
    const read = readProofLedgerValue(raw)
    expect(read.ok).toBe(true)
    expect([...read.dropped].sort()).toEqual([...DROPPED].sort())
    expect(raw.future_top).toBe(1)
  })

  it('doctor WARNs proof_ledger naming the dropped fields, listed once by runDoctor; a clean ledger adds no check', () => {
    const repo = tempRepo()
    saveProofLedger(repo.root, ledgerOf('m'))
    expect(checkProofLedger(repo.root)).toBeUndefined()
    expect(runDoctor({ repo: repo.root }).checks.filter(item => item.id === 'proof_ledger')).toHaveLength(0)

    savedWithUnknownFields(repo)
    const check = checkProofLedger(repo.root)
    expect(check?.id).toBe('proof_ledger')
    expect(check?.status).toBe('WARN')
    expectNames(check?.detail ?? '', '$.future_top', '$.entries[0].future_entry', '$.waivers[0].future_waiver')
    expect(runDoctor({ repo: repo.root }).checks.filter(item => item.id === 'proof_ledger')).toHaveLength(1)
  })
})

describe('proof ledger: a genuinely invalid value is still refused (#243)', () => {
  it('an invalid known value beside an unknown field: the ledger is started afresh, and doctor does not call it loadable', () => {
    const repo = tempRepo()
    // The same fixture without the invalid status loads: the invalid value alone starts it afresh.
    savedWithUnknownFields(repo)
    expect(loadProofLedger(repo.root, 'm', ANCHOR).entries).toHaveLength(1)
    savedWithUnknownFields(repo, raw => {
      raw.entries[0]!.status = 'MAYBE'
    })
    expect(loadProofLedger(repo.root, 'm', ANCHOR).entries).toEqual([])
    expect(checkProofLedger(repo.root)).toBeUndefined()
    const read = readProofLedgerValue(JSON.parse(readFileSync(proofLedgerPath(repo.root), 'utf8')))
    expect(read.ok).toBe(false)
    expectNames(read.ok ? '' : read.errors.join('\n'), 'entries[0].status')
  })

  it('a ledger carrying an unknown field is never written: the strict validator names it', () => {
    const repo = tempRepo()
    const ledger = { ...ledgerOf('m'), future_top: 1 } as ProofLedger
    expect(proofLedgerErrors(ledger)).toEqual(['future_top: unknown field'])
    expect(() => saveProofLedger(repo.root, ledger)).toThrow(/future_top/)
  })
})
