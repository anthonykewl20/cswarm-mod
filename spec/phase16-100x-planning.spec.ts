// v0.1.16 "100x verification", the planning side:
//   1. goal / checks / guards take 450 characters, and the Plan Preview still fits 64 x 20.
//   2. propose_mission's preflight writes a $0 `.swarm/context/<id>-file-index.md` (<= 4 KB): line
//      counts, exports with line numbers, local imports, verify cover, NO RULE and STALE up top.
//   3. The orchestrator's turn 1 carries the file index and asks for one batched measure_task call.
//   4. A Sonnet task that edits source code while verification is on is told to write its block /
//      seam models and verify/ledger.tsv rows.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { flatMissionToPacket } from '../shared/flat-mission'
import type { TaskPacket } from '../shared/schemas'
import { PANE_TEXT_WIDTH, initialUiState, panePlanLines } from '../shared/ui-state'
import { FILE_INDEX_MAX_BYTES, FILE_INDEX_TRUNCATED, buildFileIndex, fileIndexRel, preflightAndHydrate, readFileIndex } from '../supervisor/preflight'
import { ORCHESTRATOR_CONTEXT_MAX_CHARS, buildOrchestratorPrompt, buildSonnetCoderPrompt, loadInjectedFiles } from '../supervisor/prompts'
import { VERIFY_LEDGER_HEADER, filesSha256 } from '../supervisor/verify-ledger'
import { VERIFY_LEDGER_HEADER_LINE } from '../supervisor/verify-model-skill'
import { anchorOf, cand, missionOf } from './engine-fixtures'
import { cleanupTemp, tempRepo } from './helpers'

afterAll(cleanupTemp)

/** Whole words, exactly `length` characters: `t000 t001 ...` cut at a word, padded with one word. */
function words(tag: string, length: number): string {
  let text = ''
  for (let i = 0; text.length < length; i++) text += `${text === '' ? '' : ' '}${tag}${String(i).padStart(3, '0')}`
  return text.slice(0, length).trimEnd().padEnd(length, 'x')
}

const flat = (extra: Record<string, unknown> = {}) => ({ id: 'rate-limit', goal: 'Rate-limit the login endpoint', files: ['src/a.ts'], checks: ['Six bad logins in a minute answer 429'], verify: ['npm test'], ...extra })

describe('1. 450-character goal, checks and guards', () => {
  it('a flat plan takes a 450-char goal, check and guard and refuses 451', () => {
    const at = flatMissionToPacket(flat({ goal: words('g', 450), checks: [words('c', 450)], guards: [words('k', 450)] }))
    expect(at.ok, JSON.stringify(at)).toBe(true)
    for (const over of [{ goal: words('g', 451) }, { checks: [words('c', 451)] }, { guards: [words('k', 451)] }]) {
      const refused = flatMissionToPacket(flat(over))
      expect(refused.ok).toBe(false)
      if (!refused.ok) expect(refused.errors.join(' ')).toContain('451 chars, keep it under 451')
    }
  })

  it('the Plan Preview shows a whole 450-char goal and 5 checks + 3 guards of 450 chars inside 64 x 20, cut at a word with `…`', () => {
    const goal = words('g', 450)
    expect(goal).toHaveLength(450)
    const checks = [1, 2, 3, 4, 5].map(n => words(`c${n}`, 450))
    const guards = [1, 2, 3].map(n => words(`k${n}`, 450))
    const state = { ...initialUiState(), planPreview: { missionId: 'rate-limit', goal, files: ['src/a.js', 'src/b.js'], checks, guards, verify: ['node --test'], verificationDisabled: false } }
    const lines = panePlanLines(state, 20)
    expect(lines.length).toBeLessThanOrEqual(20)
    for (const line of lines) expect(line.text.length, line.text).toBeLessThanOrEqual(PANE_TEXT_WIDTH)
    const goalRows = lines.filter(line => line.key.startsWith('goal-')).map(line => line.text)
    // The whole goal, never cut mid-word (5 rows held only 320 columns of it before).
    expect(goalRows.join(' ')).toBe(goal)
    const checkRows = lines.filter(line => line.key.startsWith('check-'))
    expect(checkRows.map(line => line.text.slice(9, 10))).toEqual(['1', '2', '3', '4', '5'])
    for (const row of checkRows) expect(row.text.endsWith('…'), row.text).toBe(true)
    expect(lines.some(line => line.key === 'guard-0')).toBe(true)
  })
})

// A small ESM repo: a covered bank, a stale cart, an uncovered ledger, a test file and a `#` import.
const BANK = [
  "import { round } from './money.mjs'",
  "import { log } from '#lib/log'",
  "import fs from 'node:fs'",
  '',
  'export function withdraw(balance, amount) {',
  '  return round(balance - amount)',
  '}',
  '',
  'export const deposit = (balance, amount) => round(balance + amount)',
  'export class Vault {}',
  'export type Amount = number',
  "export { withdraw as take } from './alias.mjs'",
  '',
].join('\n')

function planRepo() {
  const repo = tempRepo()
  repo.write('src/bank.mjs', BANK)
  repo.write('src/money.mjs', 'export const round = n => Math.round(n)\n')
  repo.write('src/cart.mjs', 'export function total(items) {\n  return items.length\n}\n')
  repo.write('src/ledger.mjs', "const store = require('./store.cjs')\nmodule.exports.post = entry => store.push(entry)\n")
  repo.write('src/bank.test.mjs', "import { withdraw } from './bank.mjs'\n")
  repo.write('verify/models/bank.model.mjs', 'export default {}\n')
  repo.write('verify/models/cart.model.mjs', 'export default {}\n')
  repo.write('docs/notes/util.mjs', 'export function helper() {}\n')
  const row = (id: string, file: string, sha: string, model: string) => [id, 'block', 'bounded', 'pass', file, sha, `verify/models/${model}.model.mjs#default`, 'true', '-', '-'].join('\t')
  repo.write('verify/ledger.tsv', `${[VERIFY_LEDGER_HEADER, row('bank:withdraw', 'src/bank.mjs', filesSha256(repo.root, ['src/bank.mjs', 'verify/models/bank.model.mjs']), 'bank'), row('cart:total', 'src/cart.mjs', 'a'.repeat(64), 'cart')].join('\n')}\n`)
  repo.commit('fixture')
  return repo
}

const PLAN = {
  id: 'bank-limits',
  goal: 'Cap withdrawals at the daily limit',
  files: ['src/bank.mjs', 'src/ledger.mjs', 'src/bank.test.mjs', 'src/limits.mjs'],
  checks: ['A withdrawal over the daily limit is refused'],
  verify: ['true'],
}

describe('2. the $0 file index propose_mission writes', () => {
  it('lists line counts, exports with line numbers, local imports and verify cover, with NO RULE and STALE first', async () => {
    const repo = planRepo()
    const result = await preflightAndHydrate(repo.root, PLAN)
    expect(result.ok, JSON.stringify(result.failures)).toBe(true)
    const abs = join(repo.root, ...fileIndexRel('bank-limits').split('/'))
    expect(existsSync(abs)).toBe(true)
    const text = readFileSync(abs, 'utf8')
    expect(result.summary.file_index).toEqual({ path: '.swarm/context/bank-limits-file-index.md', files: 4, bytes: Buffer.byteLength(text), no_rule: 2, stale: 1 })
    const lines = text.split('\n')
    expect(lines[0]).toBe('# File index: bank-limits')
    // Prominent: the uncovered files and the stale row sit above every per-file section.
    const firstSection = lines.findIndex(line => line.startsWith('## '))
    expect(lines.slice(0, firstSection).find(line => line.startsWith('NO RULE'))).toMatch(/: src\/ledger\.mjs, src\/limits\.mjs$/)
    expect(lines.slice(0, firstSection).find(line => line.startsWith('STALE'))).toMatch(/: cart:total \[src\/cart\.mjs\]$/)
    expect(text).toContain('## src/bank.mjs · 12 lines · COVERED (bank:withdraw)\nexports: withdraw:5, deposit:9, Vault:10, type Amount:11, take:12\nimports: ./money.mjs, #lib/log, ./alias.mjs\n')
    expect(text).toContain('## src/ledger.mjs · 2 lines · NO RULE\nexports: post:2\nimports: ./store.cjs\n')
    expect(text).toContain('## src/bank.test.mjs · 1 lines · WAIVED (test file)\nimports: ./bank.mjs\n')
    expect(text).toContain('## src/limits.mjs · new file · NO RULE\n')
    expect(text).not.toContain('node:fs')
    // Deterministic: the same plan writes the same bytes.
    await preflightAndHydrate(repo.root, PLAN)
    expect(readFileSync(abs, 'utf8')).toBe(text)
    expect(readFileIndex(repo.root, 'bank-limits')).toBe(text)
  })

  it('indexes the repo files the plan text names, after the plan files', () => {
    const repo = planRepo()
    const index = buildFileIndex(repo.root, 'bank-limits', ['src/bank.mjs'], 'See docs/notes/util.mjs:1-3 and `src/money.mjs`; not src/nope.mjs or ../etc/passwd.')
    const sections = index.text.split('\n').filter(line => line.startsWith('## ')).map(line => line.split(' · ')[0])
    expect(sections).toEqual(['## src/bank.mjs', '## docs/notes/util.mjs', '## src/money.mjs'])
    expect(index.text).toContain('## docs/notes/util.mjs · 1 lines · NO RULE\nexports: helper:1\n')
  })

  it('stays within 4 KB, cut at a whole line with an honest truncation marker', () => {
    const repo = tempRepo()
    const files = Array.from({ length: 20 }, (_, i) => `src/module-with-a-long-name-${String(i).padStart(2, '0')}.ts`)
    for (const file of files) repo.write(file, Array.from({ length: 40 }, (_, n) => `export function exportedFunctionNumber${n}() {}\nimport './sibling-${n}.js'`).join('\n'))
    repo.commit('many')
    const index = buildFileIndex(repo.root, 'big', files)
    expect(Buffer.byteLength(index.text)).toBeLessThanOrEqual(FILE_INDEX_MAX_BYTES)
    expect(index.text.endsWith(`\n${FILE_INDEX_TRUNCATED}\n`)).toBe(true)
    expect(index.text.split('\n')[2]).toContain('module-with-a-long-name-19.ts')
  })
})

describe('3. the orchestrator turn 1 carries the file index', () => {
  const anchor = anchorOf(['OC-1'], [])
  const base = { mission: missionOf(anchor), anchor, base_commit: 'a'.repeat(40), staging_head: 'b'.repeat(40), mode: { kind: 'INITIAL' as const } }

  it('a <FILE_INDEX> block and one batched measure_task call in about 2-3 turns', () => {
    const index = '# File index: csv-export\n## src/a.ts · 10 lines · NO RULE\nexports: a:1\n'
    const prompt = buildOrchestratorPrompt({ ...base, file_index: index }).userMessage
    expect(prompt).toContain(`<FILE_INDEX>\n${index.trim()}\n</FILE_INDEX>`)
    expect(prompt).toMatch(/ONE batched measure_task call \(candidates: every task; the measure-task --batch path\)/)
    expect(prompt).toContain('about 2-3 turns in total')
    // Static first: the index sits before BASE_COMMIT, the turn-1 order after MODE.
    expect(prompt.indexOf('<FILE_INDEX>')).toBeLessThan(prompt.indexOf('BASE_COMMIT:'))
    expect(prompt.indexOf('ONE batched')).toBeGreaterThan(prompt.indexOf('MODE: INITIAL_PLANNING'))
    expect(buildOrchestratorPrompt(base).userMessage).not.toContain('FILE_INDEX')
  })

  it('the file index and the hydrated context share ORCHESTRATOR_CONTEXT_MAX_CHARS', () => {
    const index = `# File index: big\n${'exports: x:1\n'.repeat(300)}`
    const prompt = buildOrchestratorPrompt({ ...base, file_index: index, context: 'ticket body words '.repeat(3_000) }).userMessage
    const inner = (tag: string) => {
      const match = new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(prompt)
      return match?.[1] ?? ''
    }
    expect(inner('FILE_INDEX').length).toBeGreaterThan(3_000)
    expect(inner('MISSION_CONTEXT').length).toBeGreaterThan(10_000)
    expect(inner('FILE_INDEX').length + inner('MISSION_CONTEXT').length).toBeLessThanOrEqual(ORCHESTRATOR_CONTEXT_MAX_CHARS)
  })
})

describe('4. the worker writes block / seam models and ledger rows while verification is on', () => {
  const repo = tempRepo()
  repo.write('src/bank.mjs', BANK)
  repo.write('src/bank.test.mjs', 'export {}\n')
  repo.write('README.md', '# readme\n')
  const head = repo.commit('worker')
  const anchor = anchorOf(['OC-1'], [])
  const packet = (edits: string[], extra: Partial<TaskPacket> = {}) => ({ ...cand('T1', { edit_targets: edits }), worker_id: 'w1-T1', worktree: '.swarm/wt/w1-T1', receipt_hash: 'f'.repeat(64), ...extra }) as TaskPacket
  const message = (task: TaskPacket, mission = missionOf(anchor)) => buildSonnetCoderPrompt({ mission, task, files: loadInjectedFiles(repo.root, head, task) }).userMessage

  it('a source edit gets the six-question model, seam and ledger-row instructions', () => {
    const text = message(packet(['src/bank.mjs']))
    expect(text).toContain('<verify-models>')
    expect(text).toContain('verify/models/<block>.model.mjs')
    for (const question of ['state (initialStates)', 'transitions (actions)', 'preconditions', 'postconditions', 'invariants', 'liveness']) expect(text).toContain(question)
    expect(text).toContain('SHADOW_MODEL_NO_TARGET_CALL')
    expect(text).toContain('composed seam model (kind seam)')
    expect(text).toContain(`\n${VERIFY_LEDGER_HEADER}\n`)
    expect(text).toContain('status never_run, tier unverified, files_sha256 -, red_proven false, mutants -, updated_commit -')
    expect(text).toContain('test:anchor')
    // Inside the task framing, never in the static system prompt.
    expect(text.indexOf('<verify-models>')).toBeGreaterThan(text.indexOf('<cswarm-task tier="sonnet">'))
    expect(VERIFY_LEDGER_HEADER_LINE).toBe(VERIFY_LEDGER_HEADER)
  })

  it('no block with verification off, for a wiring task, or for test / doc-only edits', () => {
    expect(message(packet(['src/bank.mjs']), missionOf(anchor, { verification_mode: 'disabled', constraints: ['no verification'] }))).not.toContain('<verify-models>')
    expect(message(packet(['src/bank.mjs']), missionOf(anchor, { constraints: ['no verification'] }))).not.toContain('<verify-models>')
    expect(message(packet(['src/bank.mjs'], { task_mode: 'wiring' }))).not.toContain('<verify-models>')
    expect(message(packet(['src/bank.test.mjs', 'README.md']))).not.toContain('<verify-models>')
  })
})
