// v0.1.17 monolith slices, failing-first. From the first real mightybox mission (#4150 + #4151):
// orch-w1 spent 5/6 turns and 130k tokens and stopped NEEDS_USER with 0 workers, because a
// 79,077-token SiteHealthService.php (and two 50k-token *Test.php files) could only be admitted
// whole. Each block below goes red when its fix is reverted.
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { EDIT_SLICE_GROWTH_EXEMPT_LINES, EDIT_SLICE_PAD_LINES, editSlicesErrors, fixEditSlices, hunksOutsideSlices, isTestFile, lineHunks } from '../shared/edit-slices'
import type { EditSlice, EditSlices } from '../shared/edit-slices'
import type { BudgetMeasurement, BudgetReceipt, SwarmEvent, TaskPacket } from '../shared/schemas'
import { buildSymbolMap, formatSymbolMap, unsliceableReason } from '../shared/symbol-index'
import { formatWakePrompt, initialUiState, reduceUiState } from '../shared/ui-state'
import { TEST_FILE, lineCountOf, runAgentLint } from '../supervisor/agent-lint'
import { isTestFilePath, isTestRunnerCommand } from '../supervisor/anti-slack'
import { BUILD_META_DIRS, BUILD_META_FILE, DIST_BUNDLES, checkDist, sourceTreeDigest } from '../supervisor/doctor'
import { measureTask } from '../supervisor/measure-task'
import { testFilesOf } from '../supervisor/mutation-gate'
import { writeBoundPackets } from '../supervisor/packet-store'
import { TEST_PATH, formatPlanScaffoldDigest, preparePlanScaffold } from '../supervisor/plan-prep'
import { planCheckTask } from '../supervisor/plan-check'
import type { PlanCheckTask } from '../supervisor/plan-check'
import { planWaves } from '../supervisor/plan-waves'
import type { PlanIssue, PlanOptions } from '../supervisor/plan-waves'
import { buildFileIndex, preflightMission } from '../supervisor/preflight'
import { buildSonnetCoderPrompt, loadInjectedFiles, preInjectedOf } from '../supervisor/prompts'
import { reanchorEditSlices } from '../supervisor/seam-check'
import { parseHunks } from '../supervisor/slice-drift'
import { SpawnGate } from '../supervisor/spawn-gate'
import { CswarmError, isEntryPoint } from '../supervisor/support'
import { CSWARM_MOD_VERSION } from '../shared/version'
import { SdkAgentTransport, monolithReadRefusal } from '../supervisor/transport'
import type { AgentTransportRequest, SdkQueryFn } from '../supervisor/transport'
import { updateBoard } from '../supervisor/board-store'
import { initStagingWorktree } from '../supervisor/worktree-manager'
import { MISSION_ID, SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, reviewPacket, runMission, writeText } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import type { AgentTransportRequest as EngineRequest } from '../supervisor/transport'
import { lineOf, phpServiceMonolith, phpTestMonolith } from './fixtures/php-monolith'
import { PLUGIN_ROOT, cleanupTemp, forbidNetwork, stripClock, tempDir, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)

const SERVICE = 'backend/app/Services/SiteHealthService.php'
const TEST = 'backend/tests/Unit/Services/SiteHealthServiceTest.php'
const NOW = new Date('2026-12-13T00:00:00Z')

const service = phpServiceMonolith(160_000) // >= 80,000 pessimistic tokens
const serviceTest = phpTestMonolith(110_000) // >= 55,000 pessimistic tokens
const lines = (text: string) => text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
const methodSlice = (name: string, label = name) => {
  const start = lineOf(service, `function ${name}(`) - 4
  const end = buildSymbolMap(SERVICE, service).symbols.find(symbol => symbol.name === name)?.end as number
  return { start_line: start, end_line: end, label }
}
const SLICES: EditSlices = {
  [SERVICE]: [methodSlice('computeApplicationHealth'), methodSlice('computeApexApplicationHealth'), methodSlice('consecutiveProbeRounds')],
  [TEST]: [{ start_line: lines(serviceTest) - 10, end_line: lines(serviceTest) + 1, label: 'eof' }],
}

// #129 (design §3.13): the messages and prompt blocks below are read by their production format,
// not pinned as prose. Each reader is anchored and strict: text of another shape reads as null, so the test fails.
/** editSlicesErrors: `<path>: end_line <e> is before start_line <s>`. */
const sliceOrderErrorOf = (message: string | undefined) => {
  const m = /^(.+): end_line (\d+) is before start_line (\d+)$/.exec(message ?? '')
  return m === null ? null : { path: m[1], end: Number(m[2]), start: Number(m[3]) }
}
/** plan_waves: `task <id>: edit_slices differ from the windows the signed receipt measured (<changes> after measurement); re-measure`. */
const slicesTamperedOf = (message: string) => {
  const m = /^task (\S+): edit_slices differ from the windows the signed receipt measured \((.+) after measurement\); re-measure$/.exec(message)
  return m === null ? null : { task: m[1], changes: (m[2] as string).split(/, | or /) }
}
/** The <EDIT_SLICES> block's file lines: `- <path> (<n> lines): <start>..<end> (<label>), ...`. */
const editSlicesBlockOf = (text: string) => {
  const m = /\n<EDIT_SLICES>\n([\s\S]*?)\n<\/EDIT_SLICES>\n/.exec(text)
  if (m === null) return null
  const files = (m[1] as string).split('\n').filter(line => line.startsWith('- ')).map(line => {
    const file = /^- (\S+) \((\d+) lines\): (.+)$/.exec(line)
    if (file === null) return null
    const ranges = (file[3] as string).split(', ').map(range => {
      const r = /^(\d+)\.\.(\d+)(?: \((\w+)\))?$/.exec(range)
      return r === null ? null : { start_line: Number(r[1]), end_line: Number(r[2]), ...(r[3] === undefined ? {} : { label: r[3] }) }
    })
    return ranges.includes(null) ? null : { path: file[1], lines: Number(file[2]), ranges }
  })
  return files.includes(null) ? null : files
}
/** PHP `public function <name>(` declarations, one per line. */
const publicMethodsOf = (text: string) => [...text.matchAll(/^[ \t]*public function (\w+)\(/gm)].map(m => m[1])
/** Symbol map heads: `### Symbol & Slice Map: <path> · <n> lines · ~<tok> tokens[ [<MARKER>: <advice>]]`. */
const symbolMapHeadsOf = (text: string) =>
  text.split('\n').filter(line => line.startsWith('### Symbol')).map(line => {
    const m = /^### Symbol & Slice Map: (\S+) · (\d+) lines · ~(\d+) tokens(?: \[([A-Z_]+): (.+)\])?$/.exec(line)
    return m === null ? null : { path: m[1], lines: Number(m[2]), tokens: Number(m[3]), marker: m[4] ?? null, advice: m[5] ?? null }
  })
/** Symbol map lines: `L<start>-<end>: <name> (~<tok> tok)[ [TAG]...]`. */
const symbolLineOf = (line: string) => {
  const m = /^L(\d+)-(\d+): (\S+) \(~(\d+) tok\)((?: \[[A-Z/]+\])*)$/.exec(line)
  return m === null ? null : { start: Number(m[1]), end: Number(m[2]), name: m[3], tokens: Number(m[4]), tags: [...(m[5] as string).matchAll(/\[([A-Z/]+)\]/g)].map(t => t[1]) }
}
/** LINT_GOD_FILE_GROWTH on a sliced monolith: `+<n> lines onto a sliced <before>-line monolith; keep the edit surgical (<= <max> net lines) inside its edit_slices`. */
const slicedGrowthOf = (message: string | undefined) => {
  const m = /^\+(\d+) lines onto a sliced (\d+)-line monolith; keep the edit surgical \(<= (\d+) net lines\) inside its edit_slices$/.exec(message ?? '')
  return m === null ? null : { growth: Number(m[1]), before: Number(m[2]), max: Number(m[3]) }
}
/** Doctor text: `cswarm doctor <version>: <STATUS> (<n> ms)`, then `  <STATUS> <id>: <detail>` per check. */
const doctorTextOf = (stdout: string) => {
  const [head, ...rest] = stdout.trimEnd().split('\n')
  const h = /^cswarm doctor (\S+): (PASS|WARN|FAIL) \((\d+) ms\)$/.exec(head ?? '')
  const checks = rest.map(line => /^ {2}(PASS|WARN|FAIL) ?(\w+(?:-\w+)*): (.+)$/.exec(line))
  if (h === null || checks.includes(null)) return null
  return { version: h[1], status: h[2], ids: checks.map(c => (c as RegExpExecArray)[2]) }
}
/** checkDist stale detail: `<dir>/ changed since the build (dist/<meta>). Run npm run build in <root>`. */
const distStaleOf = (detail: string) => {
  const m = /^(\w+)\/ changed since the build \(dist\/(\S+)\)\. Run npm run build in (.+)$/.exec(detail)
  return m === null ? null : { dir: m[1], meta: m[2], root: m[3] }
}
/** The wake-up's partial-merge line and the anchors line that follows it after a blank line. */
const mergedBeforeStopOf = (wake: string) => {
  const all = wake.split('\n')
  const at = all.flatMap((line, index) => (/^Merged before the stop: /.test(line) ? [index] : []))
  if (at.length !== 1) return null
  const m = /^Merged before the stop: (\d+)\/(\d+) tasks verified & merged \((.+)\)\.$/.exec(all[at[0] as number] as string)
  const a = /^(\d+)\/(\d+) checks · (\d+)\/(\d+) guards · (\d+)\/(\d+) verified$/.exec(all[(at[0] as number) + 2] ?? '')
  if (m === null || a === null || all[(at[0] as number) + 1] !== '') return null
  const pair = (done: string | undefined, total: string | undefined) => ({ done: Number(done), total: Number(total) })
  return { merged: Number(m[1]), total: Number(m[2]), ids: (m[3] as string).split(', '), anchors: { oc: pair(a[1], a[2]), inv: pair(a[3], a[4]), pr: pair(a[5], a[6]) } }
}
/** measure-task: `read_only_ref <path>:<s>-<e> is injected as a read-only window of the sliced <path> (lines its edit_slices already hold are not counted twice)`. */
const readOnlyWindowOf = (warning: string) => {
  const m = /^read_only_ref (\S+):(\d+)-(\d+) is injected as a read-only window of the sliced (\S+) \(lines its edit_slices already hold are not counted twice\)$/.exec(warning)
  return m === null ? null : { ref: m[1], start: Number(m[2]), end: Number(m[3]), target: m[4] }
}
/** PLAN_CHECK_MISSING_SEAM's drop suffix: `; or, if <id> uses nothing <owner> changes, drop <owner> from depends_on (no re-measure: file-disjoint tasks share a wave)`. */
const seamDropOf = (message: string | undefined) => {
  const m = /; or, if (\S+) uses nothing (\S+) changes, drop (\S+) from depends_on \(no re-measure: file-disjoint tasks share a wave\)$/.exec(message ?? '')
  return m === null ? null : { task: m[1], owner: m[2], drop: m[3] }
}
/** <PLAN_SCAFFOLD> sections as `[label, items]`, in order (each line is `<label>: <items>`). */
const scaffoldSectionsOf = (digest: string) => {
  const m = /^<PLAN_SCAFFOLD>\n([\s\S]*)\n<\/PLAN_SCAFFOLD>$/.exec(digest.trim())
  if (m === null) return null
  const sections = (m[1] as string).split('\n').map(line => (line.includes(': ') ? [line.slice(0, line.indexOf(': ')), line.slice(line.indexOf(': ') + 2)] : null))
  return sections.includes(null) ? null : (sections as [string, string][])
}

function monolithRepo(): TempRepo {
  const repo = tempRepo()
  repo.write(SERVICE, service)
  repo.write(TEST, serviceTest)
  repo.commit('monolith')
  return repo
}

function candidate(slices?: EditSlices): Record<string, unknown> {
  return {
    task_id: 'T4150',
    title: 'Confirm consecutive failed probes before flapping health',
    tier: 'sonnet',
    read_only_refs: [],
    edit_targets: [SERVICE, TEST],
    contract: 'computeApplicationHealth and computeApexApplicationHealth return down only after consecutiveProbeRounds() >= CONFIRM_ROUNDS',
    verify_cmd: 'npm test',
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: ['PR-1'],
    ...(slices === undefined ? {} : { edit_slices: slices }),
  }
}

async function planInputs(repo: TempRepo, measured: Record<string, unknown>, planned: Record<string, unknown>): Promise<PlanOptions> {
  const receipt = (await measureTask({ manifest: measured, repo: repo.root, offlineFallback: true })) as BudgetReceipt
  expect(receipt.verdict).toBe('ADMIT')
  const anchor = anchorOf(['OC-1'], [{ id: 'PR-1', cmd: 'npm test' }])
  const tasksPath = join(repo.root, '.swarm', 'tasks.json')
  const boardPath = join(repo.root, '.swarm', 'board.json')
  writeFileSync(tasksPath, JSON.stringify({ tasks: [{ ...planned, receipt_hash: receipt.receipt_hash }] }))
  writeFileSync(boardPath, JSON.stringify({ mission: { ...missionOf(anchor), merge_cmd: 'git merge --no-ff --no-edit' }, outcome_anchor: anchor, base_branch: 'main', status: 'APPROVED' }))
  return { tasksPath, boardPath, outPath: join(repo.root, '.swarm', 'execution-plan.md'), repo: repo.root, now: NOW, maxPerWave: 3 }
}

async function codes(promise: Promise<unknown>): Promise<string[]> {
  try {
    await promise
  } catch (error) {
    if (error instanceof CswarmError) return ((error.details as PlanIssue[] | undefined) ?? [{ code: error.code, message: error.message }]).map(issue => issue.code ?? error.code)
    throw error
  }
  return []
}

describe('1. edit_slices admission: an 80k-token PHP class is admitted by its slices, never whole', () => {
  it('the fixture has the #4150 geometry: >= 80,000 and >= 55,000 measured tokens', () => {
    expect(Math.ceil(Buffer.byteLength(service) / 2)).toBeGreaterThanOrEqual(80_000)
    expect(Math.ceil(Buffer.byteLength(serviceTest) / 2)).toBeGreaterThanOrEqual(55_000)
  })

  it('without edit_slices: MUST_SPLIT, and the report names [MONOLITH_SLICE_REQUIRED] for both monoliths', async () => {
    const repo = monolithRepo()
    const result = (await measureTask({ manifest: candidate(), repo: repo.root, offlineFallback: true })) as BudgetMeasurement
    expect(result.verdict).toBe('MUST_SPLIT')
    expect(result.measured_initial).toBeGreaterThan(130_000)
    expect(result.warnings.filter(line => line.startsWith('[MONOLITH_SLICE_REQUIRED]'))).toHaveLength(2)
  })

  it('with edit_slices: ADMIT under 25,000 turn-1 tokens, charging padded slices + a 2,000-token margin per file, signed', async () => {
    const repo = monolithRepo()
    const receipt = (await measureTask({ manifest: candidate(SLICES), repo: repo.root, offlineFallback: true })) as BudgetReceipt
    expect(receipt.verdict).toBe('ADMIT')
    expect(receipt.measured_initial).toBeLessThan(25_000)
    expect(receipt.edit_slices_sha256).toMatch(/^[0-9a-f]{64}$/)
    const kinds = receipt.largest_first_breakdown.map(piece => piece.kind)
    expect(kinds).not.toContain('edit_target')
    expect(kinds.filter(kind => kind === 'edit_slice_margin')).toHaveLength(2)
    const service = receipt.largest_first_breakdown.filter(piece => piece.kind === 'edit_slice' && piece.spec.startsWith(`${SERVICE}:`))
    // Three methods padded by +-40 lines merge into windows that stay far below the whole file.
    expect(service.length).toBeGreaterThanOrEqual(1)
    for (const piece of service) expect((piece.end_line as number) - (piece.start_line as number)).toBeLessThan(400)
    expect(receipt.largest_first_breakdown.find(piece => piece.kind === 'edit_slice_margin')?.tokens).toBe(2_000)
  })

  it('refuses a slice of a file the task does not edit, and a slice past EOF + 1', async () => {
    const repo = monolithRepo()
    const stray = await codes(measureTask({ manifest: candidate({ 'src/other.php': [{ start_line: 1, end_line: 2 }] }), repo: repo.root, offlineFallback: true }))
    expect(stray).toEqual(['INVALID_MANIFEST'])
    const past = await codes(measureTask({ manifest: candidate({ [SERVICE]: [{ start_line: 1, end_line: lines(service) + 2 }] }), repo: repo.root, offlineFallback: true }))
    expect(past).toEqual(['INVALID_MANIFEST'])
    expect(editSlicesErrors({ [SERVICE]: [{ start_line: 9, end_line: 3 }] }, '$.edit_slices', [SERVICE]).map(sliceOrderErrorOf)).toEqual([{ path: `$.edit_slices[${JSON.stringify(SERVICE)}][0]`, end: 3, start: 9 }])
  })

  it('plan_waves refuses widened or removed slices after measurement (RECEIPT_EDIT_SLICES_TAMPERED) and accepts the measured ones', { timeout: 30_000 }, async () => {
    const wide: EditSlices = { ...SLICES, [SERVICE]: [{ start_line: 1, end_line: lines(service) }] }
    expect(await codes(planWaves(await planInputs(monolithRepo(), candidate(SLICES), candidate(wide))))).toContain('RECEIPT_EDIT_SLICES_TAMPERED')
    // plan_waves' own receipt check names the task and the fix (packet-store's later check is a second lock).
    let issues: PlanIssue[] = []
    try {
      await planWaves(await planInputs(monolithRepo(), candidate(SLICES), candidate(wide)))
    } catch (error) {
      issues = ((error as CswarmError).details as PlanIssue[] | undefined) ?? []
    }
    const tampered = issues.filter(issue => issue.code === 'RECEIPT_EDIT_SLICES_TAMPERED')
    expect(tampered.map(issue => issue.task_id)).toEqual(['T4150'])
    expect(tampered.map(issue => slicesTamperedOf(issue.message))).toEqual([{ task: 'T4150', changes: ['widened', 'narrowed', 'added', 'removed'] }])
    expect(await codes(planWaves(await planInputs(monolithRepo(), candidate(SLICES), candidate())))).toContain('RECEIPT_EDIT_SLICES_TAMPERED')
    const plan = await planWaves(await planInputs(monolithRepo(), candidate(SLICES), candidate(SLICES)))
    expect(plan.total_waves).toBe(1)
  })

  it('the spawn gate refuses a packet whose slices were widened on disk after planning', async () => {
    const repo = monolithRepo()
    const head = repo.git('rev-parse', 'HEAD')
    await planWaves(await planInputs(repo, candidate(SLICES), candidate(SLICES)))
    await initStagingWorktree(repo.root, MISSION_ID, head)
    await updateBoard(repo.root, draft => {
      draft.wave_number = 1
    })
    const path = join(repo.root, '.swarm', 'task-packets.json')
    const file = JSON.parse(readFileSync(path, 'utf8')) as { base_commit: string; packets: TaskPacket[] }
    const packet = file.packets[0] as TaskPacket
    expect(packet.edit_slices).toEqual(SLICES)
    // Even a key holder re-binding the packet cannot widen it: the receipt's edit_slices_sha256 differs.
    packet.edit_slices = { ...SLICES, [SERVICE]: [{ start_line: 1, end_line: 5_000 }] }
    expect(await codes(updateBoard(repo.root, draft => void writeBoundPackets(repo.root, file, draft)))).toEqual(['RECEIPT_EDIT_SLICES_TAMPERED'])
    writeFileSync(path, JSON.stringify(file))
    expect(await codes(new SpawnGate({ repoRoot: repo.root }).admit({ taskId: 'T4150', waveNumber: 1 }))).toEqual(['RECEIPT_EDIT_SLICES_TAMPERED'])
  })

  it("the worker's turn 1 carries the padded windows and an <EDIT_SLICES> block, byte for byte what measure-task charged", async () => {
    const repo = monolithRepo()
    const head = repo.git('rev-parse', 'HEAD')
    const receipt = (await measureTask({ manifest: candidate(SLICES), repo: repo.root, offlineFallback: true })) as BudgetReceipt
    const task = { ...candidate(SLICES), worker_id: 'w1-T4150', worktree: '.swarm/wt/w1-T4150', receipt_hash: receipt.receipt_hash } as unknown as TaskPacket
    const files = loadInjectedFiles(repo.root, head, task)
    expect(files.every(file => file.lines !== undefined)).toBe(true)
    const prompt = buildSonnetCoderPrompt({ mission: missionOf(anchorOf(['OC-1'], [])), task, files })
    const text = prompt.userMessage
    expect(text).toContain('<EDIT_SLICES>')
    const range = (slice: EditSlice) => ({ start_line: slice.start_line, end_line: slice.end_line, ...(slice.label === undefined ? {} : { label: slice.label }) })
    expect(editSlicesBlockOf(text)).toEqual([
      { path: SERVICE, lines: lines(service), ranges: (SLICES[SERVICE] ?? []).map(range) },
      { path: TEST, lines: lines(serviceTest), ranges: (SLICES[TEST] ?? []).map(range) },
    ])
    // v0.1.17 live run 25: the declarations of the public methods the test file calls (at most 12) are
    // injected read-only; a method it never calls stays out, far outside every window.
    expect(publicMethodsOf(text)).toContain('collectSignal001')
    expect(publicMethodsOf(service)).toContain('collectSignal120')
    expect(text).not.toContain('collectSignal120(')
    const charged = receipt.largest_first_breakdown.filter(piece => piece.kind === 'edit_slice').reduce((sum, piece) => sum + piece.bytes, 0)
    const injected = files.reduce((sum, file) => sum + Buffer.byteLength(`<file path="${file.path}" mode="${file.mode}" lines="${file.lines?.start}-${file.lines?.end}">\n${file.content}${file.content.endsWith('\n') ? '' : '\n'}</file>\n`), 0)
    const block = text.slice(text.indexOf('<EDIT_SLICES>'), text.indexOf('</EDIT_SLICES>') + '</EDIT_SLICES>\n'.length)
    expect(charged).toBe(injected + Buffer.byteLength(block))
    // Only the injected windows are free re-reads.
    expect(preInjectedOf(files).every(spec => /:\d+-\d+$/.test(spec))).toBe(true)
  })
})

describe('1b. $0 preflight and the Symbol & Slice Map', () => {
  it('PREFLIGHT_UNSLICEABLE_MONOLITH refuses a 60,000-token single-line bundle (and a binary) at $0; the sliceable PHP monolith passes', () => {
    const repo = tempRepo()
    repo.write('public/app.min.js', `${'var a=1;'.repeat(15_000)}\n`)
    repo.write('assets/blob.bin', new Uint8Array(120_000).fill(7).map((value, index) => (index === 10 ? 0 : value)))
    repo.write(SERVICE, service)
    repo.write('package.json', '{"scripts":{"test":"true"}}')
    repo.commit('blobs')
    const plan = (files: string[]) => ({ id: 'monolith-guard', goal: 'Fix the probe flapping in the health service', files, checks: ['a single failed probe never flips health'], verify: ['npm test'] })
    const bundle = preflightMission(repo.root, plan(['public/app.min.js']))
    expect(bundle.ok).toBe(false)
    expect(bundle.failures.map(item => item.code)).toEqual(['PREFLIGHT_UNSLICEABLE_MONOLITH'])
    expect(bundle.failures[0]?.detail).toContain('minified')
    expect(preflightMission(repo.root, plan(['assets/blob.bin'])).failures.map(item => item.code)).toEqual(['PREFLIGHT_UNSLICEABLE_MONOLITH'])
    expect(preflightMission(repo.root, plan([SERVICE])).ok).toBe(true)
    expect(unsliceableReason(SERVICE, Buffer.from(service))).toBeUndefined()
  })

  it('one undivided 45k-token function is unsliceable; the same bytes split into declarations are not', () => {
    const body = Array.from({ length: 3_000 }, (_, index) => `    $x${index} = ${index} * 2; // padding padding\n`).join('')
    const one = `<?php\nfunction giant() {\n${body}}\n`
    expect(unsliceableReason('src/giant.php', Buffer.from(one))).toContain('undivided')
    const split = `<?php\n${Array.from({ length: 30 }, (_, k) => `function part${k}() {\n${body.slice(0, Math.floor(body.length / 30))}\n}\n`).join('')}`
    expect(unsliceableReason('src/split.php', Buffer.from(split))).toBeUndefined()
  })

  it('the file index carries a Symbol & Slice Map of every symbol: MONOLITH_SLICE_REQUIRED, header, eof window, [MATCH] on mission symbols', { timeout: 30_000 }, () => {
    const repo = tempRepo()
    repo.write(SERVICE, service)
    repo.write(TEST, serviceTest)
    repo.commit('m')
    const goal = 'Fix computeApplicationHealth, computeApexApplicationHealth and consecutiveProbeRounds'
    const index = buildFileIndex(repo.root, 'health-flap', [SERVICE, TEST], goal)
    expect(Buffer.byteLength(index.text)).toBeLessThanOrEqual(32 * 1024)
    const required = { marker: 'MONOLITH_SLICE_REQUIRED', advice: 'pass edit_slices to measure-task' }
    expect(symbolMapHeadsOf(index.text)).toEqual([
      { path: SERVICE, lines: lines(service), tokens: buildSymbolMap(SERVICE, service).tokens, ...required },
      { path: TEST, lines: lines(serviceTest), tokens: buildSymbolMap(TEST, serviceTest).tokens, ...required },
    ])
    const want = buildSymbolMap(SERVICE, service).symbols.find(symbol => symbol.name === 'consecutiveProbeRounds')
    expect(index.text.split('\n').map(symbolLineOf).filter(line => line?.name === 'consecutiveProbeRounds')).toEqual([{ start: want?.start, end: want?.end, name: 'consecutiveProbeRounds', tokens: want?.tokens, tags: ['MATCH'] }])
    expect(index.text).toMatch(/header: L1-\d+ · eof_append: L\d+-\d+/)
    // 200+ methods: the scan is linear. v0.1.18: was `< 40 ms` wall time, which a loaded machine broke
    // (49 ms); then 2x the input < 2.5x the time, which load also broke (14.8 -> 40.6 ms, 2.7x). 2x input
    // separates linear (2x) from quadratic (4x) too narrowly, so compare 4x the input: linear ~4x the
    // time, quadratic ~16x. The fastest of 7 interleaved runs per size, a generous absolute bound, < 8x.
    const big = phpServiceMonolith(400_000)
    const quad = phpServiceMonolith(1_600_000)
    const map = buildSymbolMap(SERVICE, big)
    expect(map.symbols.length).toBeGreaterThan(200)
    expect(buildSymbolMap(SERVICE, quad).symbols.length).toBeGreaterThan(3.8 * map.symbols.length)
    const fastest = { one: Infinity, four: Infinity }
    for (let round = 0; round < 7; round++) {
      let started = performance.now()
      buildSymbolMap(SERVICE, big)
      fastest.one = Math.min(fastest.one, performance.now() - started)
      started = performance.now()
      buildSymbolMap(SERVICE, quad)
      fastest.four = Math.min(fastest.four, performance.now() - started)
    }
    expect(fastest.one).toBeLessThan(1_000)
    expect(fastest.four, `${fastest.one.toFixed(1)} ms -> ${fastest.four.toFixed(1)} ms`).toBeLessThan(8 * fastest.one)
    expect(Buffer.byteLength(formatSymbolMap(map, goal, 2_000))).toBeLessThanOrEqual(2_000)
    const scaffold = formatPlanScaffoldDigest(preparePlanScaffold(repo.root, { mission_id: 'health-flap', goal, files: [SERVICE] }))
    expect(scaffold).toContain('[MONOLITH_SLICE_REQUIRED]')
  })
})

describe('2. the worker never sees a monolith whole: MONOLITH_SLICE_GUARD, MONOLITH_WRITE_FORBIDDEN, LINT_EDIT_OUTSIDE_SLICE', () => {
  type FakeTool = { name: string; handler: (input: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[] }> }
  function fakeSdk(script: (call: (name: string, args: Record<string, unknown>) => Promise<string>) => Promise<void>): { query: SdkQueryFn; factory: (name: string, list: unknown[]) => never } {
    let tools: FakeTool[] = []
    const factory = (_name: string, list: unknown[]) => {
      tools = list as FakeTool[]
      return { type: 'sdk', name: 'cswarm-tools', instance: {} } as never
    }
    const query = ((args: { prompt: AsyncIterable<unknown> }) =>
      (async function* () {
        await args.prompt[Symbol.asyncIterator]().next()
        await script(async (name, input) => stripClock((await (tools.find(item => item.name === name) as FakeTool).handler(input, {})).content.map(part => part.text).join('')))
        yield { type: 'result', subtype: 'success', is_error: false, result: '{"status":"DONE","files_changed":[],"verify":{"cmd":"x","exit_code":0,"passed":true,"summary":"ok"},"notes":"n"}', modelUsage: {} }
      })()) as unknown as SdkQueryFn
    return { query, factory }
  }

  it('a whole-file read_slice of a sliced monolith is refused before any byte is read; <= 300 lines and grep pass', { timeout: 30_000 }, async () => {
    const repo = monolithRepo()
    const head = repo.git('rev-parse', 'HEAD')
    const task = { ...candidate(SLICES), worker_id: 'w1-T4150', worktree: '.', receipt_hash: 'r'.repeat(64) } as unknown as TaskPacket
    const files = loadInjectedFiles(repo.root, head, task)
    const prompt = buildSonnetCoderPrompt({ mission: missionOf(anchorOf(['OC-1'], [])), task, files })
    const out: string[] = []
    const fake = fakeSdk(async call => {
      out.push(await call('read_slice', { path: SERVICE }))
      out.push(await call('read_slice', { path: SERVICE, start_line: 1, end_line: 301 }))
      out.push(await call('grep_repo', { pattern: 'function consecutiveProbeRounds' }))
      out.push(await call('write_target', { path: SERVICE, content: '<?php\n' }))
      out.push(await call('read_slice', { path: SERVICE, start_line: 1, end_line: 300 }))
    })
    const request: AgentTransportRequest = { role: 'sonnet_coder', agentRunId: 'w1-T4150', ledgerRole: 'worker', missionId: MISSION_ID, wave: 1, taskId: 'T4150', taskTitle: task.title, prompt, repoRoot: repo.root, cwd: repo.root, task, preInjected: preInjectedOf(files), maxTurns: 8 }
    await new SdkAgentTransport({ sdkQueryFn: fake.query, mcpServerFactory: fake.factory }).runAgent(request)
    expect(out[0]).toMatch(new RegExp(`^MONOLITH_SLICE_GUARD: ${SERVICE} is ${lines(service)} lines \\(~\\d+ tokens\\)\\. Pass start_line & end_line \\(<= 300 lines\\)`))
    expect(out[0]).toContain('(computeApplicationHealth)')
    expect(out[1]).toMatch(/^MONOLITH_SLICE_GUARD: /)
    expect(out[2]).toContain('function consecutiveProbeRounds')
    expect(out[3]).toMatch(/^MONOLITH_WRITE_FORBIDDEN: /)
    expect(out[4]).toContain('namespace App\\Services;')
    expect(readFileSync(join(repo.root, SERVICE), 'utf8')).toBe(service)
    expect(monolithReadRefusal('a.php', { bytes: 200_000, totalLines: 5_000 }, 10, 309)).toBeUndefined()
  })

  it('LINT_EDIT_OUTSIDE_SLICE: an out-of-slice hunk is caught; an 80-line insertion in slice #1 never breaks slice #2 (base coordinates)', () => {
    const slices = SLICES[SERVICE] as NonNullable<EditSlices[string]>
    const base = service.split('\n')
    const [first, second] = [slices[0], slices[2]] as [{ start_line: number; end_line: number }, { start_line: number; end_line: number }]
    const grown = [...base]
    // 80 new lines inside slice #1, then a one-line change inside slice #3 (its base line number).
    grown.splice(second.start_line + 2, 1, '        $count = 0; // confirmed rounds only')
    grown.splice(first.start_line + 6, 0, ...Array.from({ length: 80 }, (_, index) => `        // confirmation note ${index}`))
    const inside = grown.join('\n')
    const lint = (after: string, extra: { allowLargeFile?: boolean } = {}) => runAgentLint({ cwd: '/nonexistent', changedFiles: [{ path: SERVICE, before: service, after }], specLiterals: [], rules: [], editSlices: { [SERVICE]: slices }, ...extra })
    expect(lint(inside, { allowLargeFile: false }).map(finding => finding.code)).toEqual([])
    const outside = [...base]
    outside.splice(20 + Math.floor(base.length / 4), 1, '        $weight = 99;')
    const findings = lint(outside.join('\n'))
    expect(findings.map(finding => finding.code)).toEqual(['LINT_EDIT_OUTSIDE_SLICE'])
    expect(hunksOutsideSlices(service, inside, slices)).toEqual([])
    expect(lineHunks('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual([{ oldStart: 2, oldCount: 1, newStart: 2, newCount: 1 }, { oldStart: 3, oldCount: 0, newStart: 4, newCount: 1 }])
  })

  it('a sliced surgical edit (<= 150 net lines) is exempt from LINT_GOD_FILE_GROWTH; the same growth unsliced is not', () => {
    const slices = SLICES[SERVICE] as NonNullable<EditSlices[string]>
    const base = service.split('\n')
    base.splice((slices[0]?.start_line as number) + 6, 0, ...Array.from({ length: 140 }, (_, index) => `        // note ${index}`))
    const after = base.join('\n')
    expect(runAgentLint({ cwd: '/x', changedFiles: [{ path: SERVICE, before: service, after }], specLiterals: [], rules: [], allowLargeFile: false, editSlices: { [SERVICE]: slices } })).toEqual([])
    const grown = service.replace('    public function computeApplicationHealth(', `${'        // more\n'.repeat(160)}    public function computeApplicationHealth(`)
    expect(runAgentLint({ cwd: '/x', changedFiles: [{ path: SERVICE, before: service, after: grown }], specLiterals: [], rules: [], allowLargeFile: false }).map(finding => finding.code)).toEqual(['LINT_GOD_FILE_GROWTH'])
    // Past 150 lines a sliced monolith still fails, but is never told to move code out of it.
    const sliced = runAgentLint({ cwd: '/x', changedFiles: [{ path: SERVICE, before: service, after: grown }], specLiterals: [], rules: [], allowLargeFile: false, editSlices: { [SERVICE]: [{ start_line: 1, end_line: lines(grown) }] } })
    expect(sliced.map(finding => finding.code)).toEqual(['LINT_GOD_FILE_GROWTH'])
    expect(slicedGrowthOf(sliced[0]?.message)).toEqual({ growth: lineCountOf(grown) - lineCountOf(service), before: lineCountOf(service), max: EDIT_SLICE_GROWTH_EXEMPT_LINES })
    expect(sliced[0]?.message).not.toContain('own module')
  })

  it('a later wave re-anchors its slices by line delta, and by label where wave 1 edited inside one, after wave 1 grew the same monolith', () => {
    const grown = service.replace('    /**\n     * The application health of a site', `${'    // wave 1 helper line\n'.repeat(80)}    /**\n     * The application health of a site`)
    const diff = spawnSync('git', ['diff', '--no-index', '-U0', '--', '-', '-'], { encoding: 'utf8' })
    expect(diff.error).toBeUndefined()
    const dir = tempDir()
    writeFileSync(join(dir, 'a.php'), service)
    writeFileSync(join(dir, 'b.php'), grown)
    const raw = spawnSync('git', ['diff', '--no-index', '-U0', join(dir, 'a.php'), join(dir, 'b.php')], { encoding: 'utf8' }).stdout
    const slices = SLICES[SERVICE] as NonNullable<EditSlices[string]>
    const moved = reanchorEditSlices({ [SERVICE]: [...slices, { start_line: 30, end_line: 40 }] }, () => parseHunks(raw), () => grown, () => lines(service))
    const at = (name: string) => buildSymbolMap(SERVICE, grown).symbols.find(symbol => symbol.name === name) as { start: number; end: number }
    // v0.1.18: slices no hunk touched shift by the exact delta (docblock lines kept), not to the label's span.
    expect(moved.slices[SERVICE]?.[2]).toEqual({ start_line: (slices[2]?.start_line ?? 0) + 80, end_line: at('consecutiveProbeRounds').end, label: 'consecutiveProbeRounds' })
    expect(moved.slices[SERVICE]?.[3]).toEqual({ start_line: 30, end_line: 40 }) // above the insertion: unmoved
    expect(moved.drift.filter(item => item.how === 'delta')).toHaveLength(3)
    // A hunk inside a labelled slice: the slice follows its declaration.
    const edited = grown.replace(/(function consecutiveProbeRounds[^\n]*\n)/, `$1${'        // wave 1 edit\n'.repeat(3)}`)
    const raw2 = (() => { writeFileSync(join(dir, 'c.php'), edited); return spawnSync('git', ['diff', '--no-index', '-U0', join(dir, 'b.php'), join(dir, 'c.php')], { encoding: 'utf8' }).stdout })()
    const followed = reanchorEditSlices({ [SERVICE]: [moved.slices[SERVICE]?.[2] as EditSlice] }, () => parseHunks(raw2), () => edited, () => lines(grown))
    const span = buildSymbolMap(SERVICE, edited).symbols.find(symbol => symbol.name === 'consecutiveProbeRounds') as { start: number; end: number }
    expect(followed.slices[SERVICE]).toEqual([{ start_line: span.start, end_line: span.end, label: 'consecutiveProbeRounds' }])
    expect(followed.drift.map(item => item.how)).toEqual(['label'])
  })
})

describe('3. polyglot test paths, symlinked CLI, build-meta freshness, partial-merge footer, /tmp hygiene', () => {
  const LARAVEL = ['backend/tests/Unit/Services/SiteHealthServiceTest.php', 'backend/tests/Unit/Jobs/ProbeSiteHealthJobTest.php', 'app/Jobs/ProbeSiteHealthJobTest.php', 'pkg/api/handler_test.go', 'tests/test_api.py', 'web/specs/cart.ts']

  it('backend/tests/**/*Test.php and friends are tests in plan-check (TEST_PATH), agent-lint, mutation-gate and verify-ledger alike', () => {
    for (const path of LARAVEL) {
      expect(isTestFile(path), path).toBe(true)
      expect(isTestFilePath(path), path).toBe(true)
      expect(TEST_FILE.test(path), path).toBe(true)
      expect(testFilesOf([{ path, added: false } as never]), path).toEqual([path])
    }
    for (const path of LARAVEL.slice(0, 5)) expect(TEST_PATH.test(path), path).toBe(true)
    for (const path of ['backend/app/Services/SiteHealthService.php', 'app/Http/Latest.php', 'src/contest.php']) {
      expect(isTestFile(path), path).toBe(false)
      expect(TEST_PATH.test(path), path).toBe(false)
    }
    // A *Test.php growing by 400 lines is a test, never LINT_GOD_FILE_GROWTH.
    const before = phpTestMonolith(40_000)
    const after = before.replace(/}\n$/, `${'    // more\n'.repeat(400)}}\n`)
    expect(runAgentLint({ cwd: '/x', changedFiles: [{ path: 'app/Jobs/ProbeSiteHealthJobTest.php', before, after }], specLiterals: [], rules: [], allowLargeFile: false })).toEqual([])
  })

  it('the CLI run through a symlinked plugin directory prints its full doctor output and exits 0 (no --preserve-symlinks-main)', () => {
    const dir = tempDir()
    const link = join(dir, 'plugins-cache-link')
    symlinkSync(PLUGIN_ROOT, link, 'dir')
    const run = spawnSync(process.execPath, [join(link, 'dist', 'supervisor-cli.mjs'), 'doctor'], { encoding: 'utf8', cwd: dir })
    expect(run.status).toBe(0)
    expect(doctorTextOf(run.stdout)).toMatchObject({ version: CSWARM_MOD_VERSION, ids: ['dist', 'node', 'git', 'version', 'measurement', 'policy'] })
    expect(run.stdout.trim().split('\n').length).toBeGreaterThan(5)
    expect(isEntryPoint(`file://${join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs')}`, ['supervisor-cli'], join(link, 'dist', 'supervisor-cli.mjs'))).toBe(true)
    expect(isEntryPoint(`file://${join(PLUGIN_ROOT, 'dist', 'measure-task.mjs')}`, ['supervisor-cli'], join(link, 'dist', 'supervisor-cli.mjs'))).toBe(false)
  })

  it('dist/.build-meta.json pins the source digests: a copied tree with newer .ts mtimes is fresh, an edited source is stale', () => {
    const meta = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'dist', '.build-meta.json'), 'utf8')) as { sources: Record<string, string> }
    for (const dir of BUILD_META_DIRS) expect(meta.sources[dir], dir).toBe(sourceTreeDigest(PLUGIN_ROOT, dir))
    const copy = join(tempDir(), 'cswarm-mod')
    mkdirSync(join(copy, 'dist'), { recursive: true })
    for (const dir of ['shared', 'hooks']) cpSync(join(PLUGIN_ROOT, dir), join(copy, dir), { recursive: true })
    for (const name of DIST_BUNDLES) writeFileSync(join(copy, 'dist', `${name}.mjs`), '// bundle\n')
    const old = new Date('2026-01-01T00:00:00Z')
    for (const name of DIST_BUNDLES) utimesSync(join(copy, 'dist', `${name}.mjs`), old, old)
    expect(checkDist(copy).status).toBe('WARN') // no meta: the mtime rule, fooled by the copy order
    writeFileSync(join(copy, 'dist', '.build-meta.json'), JSON.stringify({ schema_version: 1, sources: meta.sources }))
    expect(checkDist(copy)).toMatchObject({ status: 'PASS' })
    writeFileSync(join(copy, 'shared', 'version.ts'), `${readFileSync(join(copy, 'shared', 'version.ts'), 'utf8')}// edited\n`)
    expect(checkDist(copy)).toMatchObject({ status: 'WARN' })
    expect(distStaleOf(checkDist(copy).detail)).toEqual({ dir: 'shared', meta: BUILD_META_FILE, root: copy })
  })

  it('a BLOCKED wake-up after PARTIAL_WAVE_MERGE reports the merged, verified tasks and their verified proof', () => {
    let state = initialUiState()
    const task = (id: string, status: 'DONE' | 'FAILED') => ({ task_id: id, title: `Task ${id}`, status, tier: 'sonnet', wave: 1, turn: 1, step_context_tokens: 0, peak_step_context_tokens: 0, current_action: '' })
    const base = { at: NOW.toISOString(), mission_id: MISSION_ID }
    state = reduceUiState(state, { type: 'SWARM_EVENT', event: { ...base, type: 'PROGRESS', wave_number: 1, message: 'w1', task: task('T1', 'DONE') } as unknown as SwarmEvent })
    state = reduceUiState(state, { type: 'SWARM_EVENT', event: { ...base, type: 'PROGRESS', wave_number: 1, message: 'w1', task: task('T2', 'FAILED') } as unknown as SwarmEvent })
    const event = { at: NOW.toISOString(), mission_id: MISSION_ID, type: 'BLOCKED', reason: 'WORKER_BLOCKER_MISSING_ENV_OR_CRED: T2: no VPN', code: 'WORKER_BLOCKER_MISSING_ENV_OR_CRED', board_status: 'BLOCKED', anchor_progress: { oc: { done: 1, total: 2 }, inv: { done: 0, total: 1 }, pr: { done: 1, total: 2 } } } as unknown as Extract<SwarmEvent, { type: 'BLOCKED' }>
    state = reduceUiState(state, { type: 'SWARM_EVENT', event })
    const wake = formatWakePrompt(event, state, 'n')
    expect(mergedBeforeStopOf(wake)).toEqual({ merged: 1, total: 2, ids: ['T1'], anchors: event.anchor_progress })
  })

  it('every spec file removes its temp repos: the per-file cleanup hook is registered', () => {
    const config = readFileSync(join(PLUGIN_ROOT, 'vitest.config.ts'), 'utf8')
    expect(config).toContain("setupFiles: ['spec/temp-cleanup-setup.ts']")
    expect(readFileSync(join(PLUGIN_ROOT, 'spec', 'temp-cleanup-setup.ts'), 'utf8')).toContain('afterAll(() => cleanupTemp())')
  })
})

describe('4. live run 1 (orch-w1 6/6 turns, PLAN_CHECK_MISSING_SEAM): each wasted turn has a $0 cause, now removed', () => {
  it('a read_only_ref range on a sliced target is never called "injected whole" (that drew a needless re-measure)', async () => {
    const repo = monolithRepo()
    const manifest = { ...candidate(SLICES), read_only_refs: [`${SERVICE}:1-22`, `${TEST}:1-27`] }
    const receipt = (await measureTask({ manifest, repo: repo.root, offlineFallback: true })) as BudgetReceipt
    expect(receipt.verdict).toBe('ADMIT')
    expect(receipt.warnings.join('\n')).not.toContain('injected whole')
    // v0.1.17 live run 25: a ranged ref on a sliced target is injected read-only (it was dropped; the worker never saw it).
    expect(receipt.warnings.map(readOnlyWindowOf)).toEqual([{ ref: SERVICE, start: 1, end: 22, target: SERVICE }, { ref: TEST, start: 1, end: 27, target: TEST }])
    expect(receipt.warnings.join('\n')).not.toContain('re-measure')
  })

  it('a task that only imports a file an earlier task edits is offered the one-turn fix: drop the depends_on edge', () => {
    const JOB = 'backend/app/Jobs/ProbeSiteHealthJob.php'
    const card = { why: 'w', error_partition: ['otherwise: unchanged'] } as unknown as PlanCheckTask['spec_card']
    const t1: PlanCheckTask = { task_id: 'T1', contract: 'c', edit_targets: [SERVICE], read_only_refs: [], depends_on: [], spec_card: card }
    const t2: PlanCheckTask = { task_id: 'T2', contract: 'c', edit_targets: [JOB], read_only_refs: [], depends_on: ['T1'], spec_card: card }
    // #69: an old-style wave placement (T1 before T2), which the check now ignores.
    const ctx = { tasks: [t1, t2], importsOf: (path: string) => (path === JOB ? [SERVICE] : []), waveOf: (id: string) => (id === 'T1' ? 1 : 2) }
    const seam = planCheckTask(t2, ctx).find(issue => issue.code === 'PLAN_CHECK_MISSING_SEAM')
    expect(seamDropOf(seam?.message)).toEqual({ task: 'T2', owner: 'T1', drop: 'T1' })
    // #69: with the edge dropped, T1 is not upstream, so the import is no seam (wave placement is never read).
    const dropped = planCheckTask({ ...t2, depends_on: [] }, ctx).find(issue => issue.code === 'PLAN_CHECK_MISSING_SEAM')
    expect(dropped).toBeUndefined()
  })

  it('the plan scaffold no longer calls an imported file "wave 1": importers wait only to use what changes', () => {
    const repo = tempRepo()
    repo.write('backend/composer.json', JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }))
    repo.write(SERVICE, service)
    repo.write('backend/app/Jobs/ProbeSiteHealthJob.php', '<?php\n\nnamespace App\\Jobs;\n\nuse App\\Services\\SiteHealthService;\n\nclass ProbeSiteHealthJob\n{\n}\n')
    repo.commit('m')
    const digest = formatPlanScaffoldDigest(preparePlanScaffold(repo.root, { mission_id: 'm', goal: 'g', files: [SERVICE, 'backend/app/Jobs/ProbeSiteHealthJob.php'] }))
    const sections = scaffoldSectionsOf(digest)
    expect(sections?.map(([label]) => label).slice(0, 5)).toEqual(['literals (verbatim)', 'core (an importer waits only to use what changes)', 'one-way doors', 'seams', 'leaves'])
    expect(sections?.[1]?.[1]).toBe(SERVICE)
    expect(digest).not.toContain('wave 1 core')
  })
})

describe('5. live run 2 (both tasks merged, then FIX_OVERSIZED and a no-runner mutation waiver)', () => {
  it('fixEditSlices: owner slices, the wave\'s new-side hunks and +-20 lines around each finding, clamped and merged', () => {
    const slices = fixEditSlices({ totalLines: 5_000, ownerSlices: [{ start_line: 2_600, end_line: 2_640 }], changed: [{ oldStart: 2_610, oldCount: 0, newStart: 2_611, newCount: 12 }, { oldStart: 4_990, oldCount: 1, newStart: 4_998, newCount: 0 }], findingLines: [2_700, 4_995] })
    expect(slices).toEqual([
      { start_line: 2_600, end_line: 2_640, label: 'review fix' },
      { start_line: 2_680, end_line: 2_720, label: 'review fix' },
      { start_line: 4_975, end_line: 5_001, label: 'review fix' },
    ])
    expect(fixEditSlices({ totalLines: 10, ownerSlices: [], changed: [], findingLines: [] })).toBeUndefined()
    const many = fixEditSlices({ totalLines: 100_000, ownerSlices: [], changed: [], findingLines: Array.from({ length: 30 }, (_, index) => 1_000 * (index + 1)) })
    expect(many).toHaveLength(12)
    expect(editSlicesErrors({ 'a.php': many }, '$.edit_slices', ['a.php'])).toEqual([])
  })

  it('a project test script is a test runner (php bin/run-tests, composer test, ./run-tests.sh); other scripts are not', () => {
    for (const cmd of ['php backend/bin/run-tests', 'cd backend && composer test', 'composer run-script test', './run-tests.sh', 'bash scripts/test.sh', 'python3 run_tests.py', 'node tests.mjs']) expect(isTestRunnerCommand(cmd), cmd).toBe(true)
    for (const cmd of ['php artisan migrate', 'node scripts/test-data.js', 'bash deploy.sh', 'php bin/console cache:clear', 'grep -q test src/a.ts']) expect(isTestRunnerCommand(cmd), cmd).toBe(false)
  })

  it('a reviewer fix of a monolith is admitted through windows around the wave\'s edit and the finding line, and the mission is DONE', { timeout: SLOW }, async () => {
    const BIG = 'src/big.js'
    const TESTS = 'test/big.test.js'
    const VERIFY = 'node --test test/*.test.js'
    const fn = (index: number) => `/** Signal ${index}: a scaled reading, kept stable for the dashboards that chart it. */\nexport function f${index}(x) {\n  return x + ${index}\n}\n`
    const big = Array.from({ length: 900 }, (_, index) => fn(index + 1)).join('\n')
    expect(Math.ceil(Buffer.byteLength(big) / 2)).toBeGreaterThan(46_848)
    const at = lineOf(big, 'export function f450(') + 1 // the `return` line
    const testBase = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { f1 } from '../src/big.js'\n\ntest('f1 adds one', () => assert.equal(f1(1), 2))\n"
    const repo = repoWith({ 'package.json': '{ "name": "big", "private": true, "type": "module" }\n', [BIG]: big, [TESTS]: testBase })
    const doubled = big.replace('  return x + 450\n', '  return x * 2\n')
    const reviewed = big.replace('  return x + 450\n', '  return Math.trunc(x) * 2\n')
    const testT1 = `${testBase.replace("import { f1 }", "import { f1, f450 }")}test('f450 doubles', () => assert.equal(f450(3), 6))\n`
    const testFix = `${testT1}test('f450 drops the fraction first', () => assert.equal(f450(3.5), 6))\n`
    const write = (req: EngineRequest, files: Record<string, string>): Partial_ => {
      for (const [path, content] of Object.entries(files)) writeText(join(req.cwd, path), content)
      return { packet: { status: 'DONE', files_changed: Object.keys(files), verify: { cmd: VERIFY, exit_code: 0, passed: true, summary: 'ok' }, notes: 'implemented' } }
    }
    const transport = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: [BIG, TESTS], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'f450() exported from src/big.js', edit_slices: { [BIG]: [{ start_line: at - 2, end_line: at + 1, label: 'f450' }] } } as never]),
      reviewer: (req, nth) => ({ packet: nth === 1 ? reviewPacket(req, 'FAIL', [{ outcome_id: 'OC-1', file: BIG, line: at, issue: 'f450 keeps the fraction of a fractional reading', required_fix: 'truncate x before doubling, and test 3.5' }]) : reviewPacket(req, 'PASS') }),
      worker: req => (req.taskId?.startsWith('fix-') === true ? write(req, { [BIG]: reviewed, [TESTS]: testFix }) : write(req, { [BIG]: doubled, [TESTS]: testT1 })),
    })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), transport)
    expect(run.result.reason).toBeUndefined()
    expect(run.result.status).toBe('DONE')
    const fix = transport.calls.find(call => call.taskId === 'fix-w1-c1-1')?.task as TaskPacket
    const windows = fix.edit_slices?.[BIG] ?? []
    expect(windows.some(slice => slice.start_line <= at && at <= slice.end_line)).toBe(true)
    expect(run.board.tasks['fix-w1-c1-1']?.measured_initial_tokens).toBeLessThan(25_000)
    expect(repo.git('show', `swarm/${MISSION_ID}:${BIG}`)).toContain('  return Math.trunc(x) * 2')
  })
})
