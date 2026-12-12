// FIX-LIVE-6 (seam Run 5): the wave-2 reviewer was never told that the engine had granted T2's gate
// repair verify/models/quota.model.mjs and src/quota.ts (GATE_SCOPE_EXTENDED), nor that the engine's
// own `verify run` rewrites verify/ledger.tsv's status / hash columns. It failed T2 as out-of-target
// and "hand-edited", and the fix cycle reverted the model, which brought the surviving mutants back.

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

import type { MissionPacket, TaskPacket } from '../shared/schemas'
import { buildOpusReviewerPrompt } from '../supervisor/prompts'
import type { ReviewerPromptInput } from '../supervisor/prompts'
import type { AgentTransportRequest } from '../supervisor/transport'
import { reviewPacket } from './engine-fixtures'
import type { Partial_ } from './engine-fixtures'
import { LIVE, MODEL_STRONG, QUOTA_CLEAN, decisionsOf, packetDone, repairGood, replay, stagingFile } from './seam-live-replay'

const SLOW = 60_000

const EXTENSION_LINE =
  'SCOPE_EXTENDED T2: the engine granted T2 also verify/models/quota.model.mjs, src/quota.ts, because its inherited check model:quota-block (deferred by T1) failed; its gate repair edited them and every gate ran again.'
const RULE_LINE =
  'SCOPE_EXTENDED_RULE: edits by a task to its engine-granted files are in scope: never fail it or ask to revert them as outside its edit_targets. Judge them on their merits: behaviour-preserving, with no check weakened (no tier lowered, no model weakened, no test edited to pass).'
const LEDGER_LINE =
  "ENGINE_WRITTEN: in verify/ledger.tsv the status, tier, files_sha256, red_proven, mutants and updated_commit columns are rewritten by the engine's own verify run in each task's gate (updated_commit is that task's base commit, by design): never call them hand-edited or ask a worker to regenerate them; judge a row's property_id, kind, covered_files and model_export."

/** The files a diff section names (`diff --git a/<path> b/<path>`). */
const diffFiles = (text: string): string[] => [...text.matchAll(/^diff --git a\/(\S+) b\//gm)].map(match => match[1] as string)

/**
 * A reviewer that follows its prompt the way the live one did: a file the wave changed outside every
 * task's edit_targets (and not engine-granted) must be reverted; a ledger row nothing says the engine
 * wrote is "hand-edited". Otherwise PASS.
 */
function promptFollowing(req: AgentTransportRequest): Partial_ {
  const msg = req.prompt.userMessage
  if (req.wave !== 2) return { packet: reviewPacket(req, 'PASS') }
  const scope = JSON.parse(/^WAVE_SCOPE: (.*)$/m.exec(msg)?.[1] ?? '{}') as { tasks: { edit_targets: string[] }[] }
  const allowed = new Set(scope.tasks.flatMap(task => task.edit_targets))
  for (const match of msg.matchAll(/^SCOPE_EXTENDED \S+: the engine granted \S+ also (.+?), because/gm)) for (const file of (match[1] as string).split(', ')) allowed.add(file)
  const current = /^CURRENT_WAVE_DIFF \(git diff ([0-9a-f]{40})\.\.\.[^)]*\):\n([\s\S]*?)^CUMULATIVE_DIFF/m.exec(msg)
  const base = current?.[1] ?? ''
  const changed = diffFiles(current?.[2] ?? '')
  const fixes = changed
    .filter(file => !allowed.has(file))
    .map(file => ({ outcome_id: 'OC-5', file, issue: `Scope violation: ${file} is not one of the wave's edit_targets`, required_fix: `Restore ${file} to its content at ${base}` }))
  if (changed.includes('verify/ledger.tsv') && !/^ENGINE_WRITTEN: in verify\/ledger\.tsv /m.test(msg)) {
    fixes.push({ outcome_id: 'OC-5', file: 'verify/ledger.tsv', issue: 'The quota-block row was hand-written', required_fix: 'Regenerate the row with the verify tooling' })
  }
  return { packet: fixes.length === 0 ? reviewPacket(req, 'PASS') : reviewPacket(req, 'FAIL', fixes) }
}

/** The live reviewer, prompt or no prompt: wave 2's first review orders the model reverted. */
function revertsTheModel(req: AgentTransportRequest, nth: number): Partial_ {
  if (req.wave !== 2 || req.agentRunId.endsWith('-c2')) return promptFollowing(req)
  const base = /^CURRENT_WAVE_DIFF \(git diff ([0-9a-f]{40})/m.exec(req.prompt.userMessage)?.[1] ?? ''
  void nth
  return { packet: reviewPacket(req, 'FAIL', [{ outcome_id: 'OC-5', file: 'verify/models/quota.model.mjs', issue: 'Scope violation: T2 edited the model', required_fix: `Restore verify/models/quota.model.mjs to its content at ${base}` }]) }
}

/** A fixer that obeys every "Restore <file> to its content at <sha>" line of its contract. */
function obeys(req: AgentTransportRequest): Partial_ {
  const task = req.task as TaskPacket
  const restored: string[] = []
  for (const match of task.contract.matchAll(/Restore (\S+) to its content at ([0-9a-f]{40})/g)) {
    const [, file, sha] = match as unknown as [string, string, string]
    const text = execFileSync('git', ['show', `${sha}:${file}`], { cwd: req.cwd }).toString('utf8')
    execFileSync('sh', ['-c', 'cat > "$1"', 'sh', file], { cwd: req.cwd, input: text })
    restored.push(file)
  }
  return packetDone(req, restored)
}

/** A fixer that follows its contract's ENGINE-GRANTED SCOPE advice: the revert is disputed, nothing changes. */
function disputes(req: AgentTransportRequest): Partial_ {
  const done = packetDone(req, []) as { packet: Record<string, unknown> }
  return { packet: { ...done.packet, dispositions: [{ finding_id: 'OC-5', action: 'DISPUTED', ref: 'verify/models/quota.model.mjs:1', summary: 'engine-granted scope: reverting re-fails model:quota-block' }] } }
}

const goodRun = (extra: Parameters<typeof replay>[0] = {}) => replay({ repair: repairGood, ...extra })

describe('FIX-LIVE-6: the wave reviewer and the fix cycle know an engine-granted scope extension', () => {
  it('(a)+(b) the wave-2 review prompt carries the extension, the rule and the ledger note; a reviewer that follows it passes and the mission reaches DONE', { timeout: SLOW * 6 }, async () => {
    const { repo, run, transport } = await goodRun({ reviewer: promptFollowing })
    const w2 = transport.calls.filter(call => call.role === 'opus_reviewer' && call.wave === 2)
    const msg = w2[0]?.prompt.userMessage ?? ''
    expect(msg).toContain(EXTENSION_LINE)
    expect(msg).toContain(RULE_LINE)
    expect(msg).toContain(LEDGER_LINE)
    // Wave 1 had no extension: no extension line in its review.
    const w1 = transport.calls.find(call => call.role === 'opus_reviewer' && call.wave === 1)
    expect(w1?.prompt.userMessage).not.toContain('SCOPE_EXTENDED')
    expect(run.result.status, run.result.reason).toBe('DONE')
    expect(w2.length).toBe(1)
    expect(transport.ids().filter(id => id.includes('fix-'))).toEqual([])
    expect(stagingFile(run, repo, 'verify/models/quota.model.mjs')).toBe(MODEL_STRONG)
    expect(stagingFile(run, repo, 'src/quota.ts')).toBe(QUOTA_CLEAN)
  })

  it('(d) a fix cycle after an extension keeps the extended scope and the advice; a revert is still judged by the gates', { timeout: SLOW * 6 }, async () => {
    const { run, transport } = await goodRun({ reviewer: revertsTheModel, fix: obeys })
    const fix = transport.calls.find(call => call.agentRunId.includes('fix-w2-c1-'))
    expect(fix, transport.ids().join(' ')).toBeDefined()
    const task = fix?.task as TaskPacket
    expect(task.edit_targets).toEqual(['verify/models/quota.model.mjs', 'src/quota.ts'])
    expect(task.contract).toContain('ENGINE-GRANTED SCOPE: T2 was granted verify/models/quota.model.mjs, src/quota.ts when its inherited check model:quota-block (deferred by T1) failed')
    expect(task.contract).toContain('never lower a tier, weaken the model or edit tests to pass')
    // No gate is weakened: the obeyed revert brings the surviving mutants back and fails the task.
    expect(run.result.status, run.result.reason).toBe('FAILED')
    expect(run.result.reason).toMatch(/PROPERTY_VIOLATED: fix-w2-c1-1: model quota-block failed .*SURVIVING_MODEL_MUTANT/)
    expect(decisionsOf(run).some(d => d.startsWith('FIX_OUT_OF_SCOPE'))).toBe(false)
  })

  it('(d) a fixer that disputes the revert of its engine-granted scope is believed by the next review: DONE', { timeout: SLOW * 6 }, async () => {
    const { repo, run, transport } = await goodRun({ reviewer: revertsTheModel, fix: disputes })
    expect(run.result.status, run.result.reason).toBe('DONE')
    const c2 = transport.calls.find(call => call.role === 'opus_reviewer' && call.agentRunId.endsWith('-c2'))
    expect(c2?.prompt.userMessage).toContain(EXTENSION_LINE)
    expect(stagingFile(run, repo, 'verify/models/quota.model.mjs')).toBe(MODEL_STRONG)
  })

  it('(d) a reviewer fix of a file only the extension grants is routed to the extended task, not FIX_OUT_OF_SCOPE', { timeout: SLOW * 6 }, async () => {
    // T1 writes the model as a verify output without owning it: only T2's extension makes it fixable.
    const t1 = { ...(LIVE.packets[0] as TaskPacket), edit_targets: ['src/quota.ts', 'test/quota.test.ts'] }
    const { run, transport } = await goodRun({ packets: [t1, LIVE.packets[1] as Record<string, unknown>], reviewer: revertsTheModel, fix: disputes })
    expect(decisionsOf(run).some(d => d.startsWith('GATE_SCOPE_EXTENDED T2: model:quota-block'))).toBe(true)
    expect(run.result.reason ?? '').not.toContain('FIX_OUT_OF_SCOPE')
    const fix = transport.calls.find(call => call.agentRunId.includes('fix-w2-c1-'))
    expect((fix?.task as TaskPacket | undefined)?.edit_targets).toEqual(['verify/models/quota.model.mjs', 'src/quota.ts'])
    expect(run.result.status, run.result.reason).toBe('DONE')
  })

  it('(d) an extended file another fix of the same cycle names is not added twice: the granted files share one fixer (FIX-LIVE-8), each listed once', { timeout: SLOW * 6 }, async () => {
    const both = (req: AgentTransportRequest, nth: number): Partial_ => {
      const first = revertsTheModel(req, nth) as { packet: { fixes: { outcome_id: string; file: string; issue: string; required_fix: string }[] } }
      if (req.wave !== 2 || req.agentRunId.endsWith('-c2')) return first
      return { packet: { ...first.packet, fixes: [...first.packet.fixes, { outcome_id: 'OC-5', file: 'src/quota.ts', issue: 'Scope violation: T2 edited quota.ts', required_fix: 'Restore src/quota.ts' }] } }
    }
    const { transport } = await goodRun({ reviewer: both, fix: disputes })
    const targets = transport.calls.filter(call => call.agentRunId.includes('fix-w2-c1-')).map(call => (call.task as TaskPacket).edit_targets)
    expect(targets).toEqual([['src/quota.ts', 'verify/models/quota.model.mjs']])
  })
})

// ---------------------------------------------------------------------------------------------
// (c) No extension: the reviewer prompt is byte-identical to 71af0fc's.

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')
const T2 = { ...(LIVE.packets[1] as TaskPacket), worker_id: 'w2-T2', worktree: '.swarm/wt/w2-T2', receipt_hash: 'f'.repeat(64) } as TaskPacket
const CODE_DIFF = 'diff --git a/src/dispatcher.ts b/src/dispatcher.ts\nindex 1111111..2222222 100644\n--- a/src/dispatcher.ts\n+++ b/src/dispatcher.ts\n@@ -1 +1 @@\n-old\n+new\n'
const LEDGER_DIFF = 'diff --git a/verify/ledger.tsv b/verify/ledger.tsv\nindex 3333333..4444444 100644\n--- a/verify/ledger.tsv\n+++ b/verify/ledger.tsv\n@@ -1 +1 @@\n-a\n+b\n'
const mission = LIVE.mission as MissionPacket & { outcome_anchor: ReviewerPromptInput['anchor'] }
const input = (diff: string): ReviewerPromptInput => ({
  mission: { mission_id: mission.mission_id, goal: mission.goal, scope: mission.scope, non_goals: mission.non_goals, constraints: mission.constraints, acceptance: mission.acceptance },
  anchor: mission.outcome_anchor,
  wave: { wave_number: 2, review_cycle: 1, tasks: [T2], required_ids: ['OC-3', 'OC-4', 'OC-5'] },
  proofs: [],
  staging_branch: 'swarm/quota-remaining-shape',
  base_commit: 'a'.repeat(40),
  wave_base_head: 'b'.repeat(40),
  current_wave_diff: diff,
  cumulative_diff: diff,
})
/** sha256 of buildOpusReviewerPrompt(...).userMessage at 71af0fc (before FIX-LIVE-6). */
const BEFORE = { code: 'e607480dad4dacb903109ee77455f2ab927d870f9509649577e43b67ed916846', ledger: '17f1ebc6a5fd885d57169fab50f8b9c30072ad23ade1d848d3434830e56af907' }

describe('FIX-LIVE-6 (c): without an extension the reviewer prompt is unchanged', () => {
  it('a wave with no extension and no ledger change: byte-identical', () => {
    expect(sha(buildOpusReviewerPrompt(input(CODE_DIFF)).userMessage)).toBe(BEFORE.code)
  })

  it('a wave with no extension that changes verify/ledger.tsv: only the ENGINE_WRITTEN line is added', () => {
    const msg = buildOpusReviewerPrompt(input(CODE_DIFF + LEDGER_DIFF)).userMessage
    expect(msg).toContain(`\n${LEDGER_LINE}\n`)
    expect(msg).not.toContain('SCOPE_EXTENDED')
    expect(sha(msg.replace(`\n${LEDGER_LINE}`, ''))).toBe(BEFORE.ledger)
  })

  it('the extension block is bounded: at most 4 extensions and 8 files each, every line one line', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ task_id: `T${i + 1}`, files: Array.from({ length: 12 }, (_, j) => `src/f${i}-${j}.ts`), check: 'model:quota-block', from: 'T0' }))
    const msg = buildOpusReviewerPrompt({ ...input(CODE_DIFF), wave: { ...input(CODE_DIFF).wave, scope_extensions: many } }).userMessage
    const lines = msg.split('\n').filter(line => line.startsWith('SCOPE_EXTENDED '))
    expect(lines.length).toBe(5)
    expect(lines.at(-1)).toBe('SCOPE_EXTENDED (3 more task(s) not listed): T5, T6, T7')
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(400)
    expect(lines[0]).toContain('src/f0-7.ts and 4 more')
    expect(msg).toContain(RULE_LINE)
  })
})
