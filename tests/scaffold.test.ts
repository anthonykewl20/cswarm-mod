import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

import { canonicalJson, normalizeRepoPath } from '../shared/canonical'
import { NdjsonLineBuffer } from '../shared/ndjson'
import type { AgentUsageEvent, TaskProgressRecord } from '../shared/schemas'
import { formatStatusLine, initialUiState, reduceUiState } from '../shared/ui-state'
import type { SwarmUiAction, SwarmUiState } from '../shared/ui-state'

const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const
const AT = '2026-12-09T10:00:00Z'
const MISSION_ID = 'csv-export'

const pane = <S extends (typeof SURFACES)[number]>(surface: S) => ({
  plugin: 'cswarm-mod',
  surface,
  component: 'Pane' as const,
  requestId: 'cswarm-dashboard',
  props: {
    title: 'cswarm',
    isFocused: false,
    bodyColumns: 100,
    placement: 'dock' as const,
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
})

function task(id: string, wave: number, status: TaskProgressRecord['status']): TaskProgressRecord {
  return {
    task_id: id,
    title: `Build the ${id} part of CSV export`,
    wave,
    worker_id: `W-${id}`,
    tier: 'haiku',
    depends_on: [],
    satisfies_outcomes: ['OC-1'],
    produces_proofs: ['PR-1'],
    measured_initial_tokens: 40_000,
    status,
    current_action: '',
    turn: 0,
    max_turns: 4,
    step_context_tokens: 0,
    peak_step_context_tokens: 0,
  }
}

const workerUsage: AgentUsageEvent = {
  type: 'AGENT_USAGE',
  at: AT,
  mission_id: MISSION_ID,
  agent_run_id: 'w1-T2',
  role: 'worker',
  tier: 'haiku',
  primary_model: 'claude-haiku-5-5',
  wave: 1,
  task_id: 'T2',
  task_title: 'Build the T2 part of CSV export',
  turn: 2,
  max_turns: 4,
  step_context_tokens: 66_000,
  soft_cap: 80_000,
  hard_cap: 95_000,
  accounting_source: 'LIVE_STREAM_ESTIMATE',
  lifecycle_status: 'ACTIVE',
  delta: { fresh_input_tokens: 2_000, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 24_000, output_tokens: 700 },
  current_action: 'editing the exporter',
  current_file: 'src/export/csv.ts',
}

/** A run built with the same pure reducer the hooks use, through extensionless ../shared imports. */
function runningState(): SwarmUiState {
  const actions: SwarmUiAction[] = [
    { type: 'SCOUT_STARTED' },
    { type: 'MISSION_PROPOSED', missionId: MISSION_ID, anchorHash: 'a'.repeat(64), missionHash: 'b'.repeat(64), baseCommit: 'c'.repeat(40), proposedTurn: 1, anchorTotals: { oc: 2, inv: 1, pr: 2 } },
    { type: 'APPROVED_BY_COMMAND', missionHash: 'b'.repeat(64) },
    { type: 'LAUNCHED', missionHash: 'b'.repeat(64) },
    {
      type: 'SWARM_EVENT',
      event: {
        type: 'PROGRESS',
        at: AT,
        mission_id: MISSION_ID,
        wave_number: 1,
        message: 'wave 1 coding',
        wave_phase: 'CODING',
        plan: {
          staging_branch: 'cswarm/csv-export',
          total_waves: 2,
          waves: [
            { wave_number: 1, task_ids: ['T1', 'T2'] },
            { wave_number: 2, task_ids: ['T3'] },
          ],
          tasks: [task('T1', 1, 'DONE'), task('T2', 1, 'ACTIVE'), task('T3', 2, 'QUEUED')],
        },
      },
    },
    { type: 'SWARM_EVENT', event: workerUsage },
  ]
  return actions.reduce(reduceUiState, initialUiState(true))
}

/**
 * Seeds the plugin's stored UI state from beneath: a read of a key never written answers the
 * seed; once the plugin writes (a button press), the kit's stored value is read instead.
 */
function seed(on: On, state: SwarmUiState, shape = 'ui-3'): void {
  on('state.get', async ($, e, next) => {
    const answer = await next(e)
    if (answer.deny !== undefined || answer.value.value !== undefined) return answer
    return { value: { value: { shape, value: state }, version: answer.value.version } }
  })
}

/** Every drawn line's width: each Text is one line; a row of Buttons is `[ a ] [ b ]`. */
async function drawnWidths(ui: { findAll: (query: { type: string }) => Promise<{ text: string; props: Record<string, unknown> }[]> }): Promise<{ lines: string[]; widest: number }> {
  const texts = (await ui.findAll({ type: 'Text' })).map(found => found.text)
  const buttons = await ui.findAll({ type: 'Button' })
  const drawn = (button: { text: string; props: Record<string, unknown> }) => (button.props.plain === true ? button.text : `[ ${button.text} ]`)
  const tabs = buttons.filter(button => String(button.props.key ?? '').startsWith('tab-')).map(drawn).join(' ')
  const footer = buttons.filter(button => button.props.key === 'hide' || button.props.key === 'abort').map(drawn).join(' ')
  const waves = buttons.filter(button => String(button.props.key ?? '').startsWith('wave-toggle-')).map(drawn)
  const lines = [...texts, tabs, footer, ...waves]
  return { lines, widest: Math.max(...lines.map(line => line.length)) }
}

describe('cswarm-mod scaffold', () => {
  test('shared modules load in the Mod runner through extensionless imports', () => {
    expect(canonicalJson({ b: 1, a: [true, null] })).toBe('{"a":[true,null],"b":1}')
    expect(normalizeRepoPath('./src//a.ts:1-2')).toEqual({ ok: true, filePath: 'src/a.ts', startLine: 1, endLine: 2, canonicalSpec: 'src/a.ts:1-2' })
    expect(new NdjsonLineBuffer().push('{"a":1}\n')).toHaveLength(1)
    expect(formatStatusLine(initialUiState())).toBeUndefined()
    // No `cswarm · ` prefix: Claude Code draws `cswarm-mod: ` before the line itself.
    expect(formatStatusLine(runningState())).toBe('33% (1/3 tasks) · W1/2 Coding · 66.7k tok · /swarm-status · /swarm-tokens')
  })

  test('the idle dashboard renders on every surface, with single-bracket buttons', async $ => {
    for (const surface of SURFACES) {
      const ui = await $.ui.mount(pane(surface))
      expect((await ui.find({ text: /No swarm running/ }))?.text).toContain('/swarm <goal> starts one')
      expect((await ui.find({ type: 'Button', key: 'tab-PROGRESS' }))?.text).toBe('▸ 1: Progress')
      expect((await ui.find({ type: 'Button', key: 'tab-TOKENS' }))?.text).toBe('2: Tokens')
      expect(await ui.find({ text: /Haiku 80k\/95k · Sonnet 120k\/150k · Opus 120k\/150k/ })).toBeDefined()
      expect(await ui.find({ text: /\/swarm <goal>/ })).toBeDefined()
      expect((await ui.find({ type: 'Button', key: 'hide' }))?.text).toBe('Hide (Esc)')
      // The terminal draws `[ ]` around a Button label: no label may carry its own.
      for (const button of await ui.findAll({ type: 'Button' })) expect(button.text).not.toMatch(/[[\]]/)
      expect((await drawnWidths(ui)).widest).toBeLessThanOrEqual(66)
    }
  })

  test('the PROGRESS tab renders the header badge, agent cards, wave checklist and footer', async ($, on) => {
    seed(on, runningState())
    for (const surface of SURFACES) {
      const ui = await $.ui.mount(pane(surface))
      expect((await ui.find({ type: 'Button', key: 'tab-PROGRESS' }))?.text).toBe('▸ 1: Progress')
      expect((await ui.find({ type: 'Button', key: 'tab-TOKENS' }))?.text).toBe('2: Tokens · 66.7k')
      expect(await ui.find({ text: /^csv-export · W1\/2 · CODING$/ })).toBeDefined()
      expect(await ui.find({ text: /^cswarm\/csv-export · 1\/3 tasks \(33%\)$/ })).toBeDefined()
      expect(await ui.find({ text: /^━+░+  33%$/ })).toBeDefined()
      expect(await ui.find({ text: /^● T2 · Build the T2 part of CSV export \[Haiku · T2\/4\]$/ })).toBeDefined()
      expect(await ui.find({ text: /^ {2}━+░* 66\.0k\/80k · editing the exporter$/ })).toBeDefined()
      expect((await ui.find({ type: 'Button', key: 'wave-toggle-1' }))?.text).toMatch(/^● Wave 1 · Coding · 1\/2/)
      expect((await ui.find({ type: 'Button', key: 'wave-toggle-2' }))?.text).toMatch(/^○ Wave 2 · Queued · 0\/1/)
      expect(await ui.find({ text: /✓ T1 · Build the T1 part of CSV export · done/ })).toBeDefined()
      expect(await ui.find({ text: /● T2 · Build the T2 part of CSV export · coding/ })).toBeDefined()
      expect(await ui.find({ text: /OC 0\/2 · INV 0\/1 · PR 0\/2/ })).toBeDefined()
      expect((await ui.find({ type: 'Button', key: 'abort' }))?.text).toBe('Abort')
      expect(await ui.find({ text: /#|Live Progress|Token Ledger/ })).toBeUndefined()
      expect((await drawnWidths(ui)).widest).toBeLessThanOrEqual(66)
    }
  })

  test('the TOKENS tab renders the run summary, two-line agent cards and tier bars', async ($, on) => {
    seed(on, { ...runningState(), activeTab: 'TOKENS' })
    for (const surface of SURFACES) {
      const ui = await $.ui.mount(pane(surface))
      expect(await ui.find({ text: /^Total 66\.7k · Warm 95\.2% · Net 60\.6% · 0 cap hits$/ })).toBeDefined()
      expect(await ui.find({ text: /^In 2\.0k · Hit 40\.0k · Wr 24\.0k · Out 0\.7k · 0-tok steps: 0$/ })).toBeDefined()
      expect(await ui.find({ text: /^Agent +Tier +Trn +Peak\/Cap +Total +Warm$/ })).toBeDefined()
      expect(await ui.find({ text: /^w1-T2 +Haiku +2\/4 +66\.0k\/80k! +66\.7k +95\.2%$/ })).toBeDefined()
      expect(await ui.find({ text: /^ {2}in 2\.0k · hit 40\.0k · wr 24\.0k · out 0\.7k · T2 Build the T2/ })).toBeDefined()
      expect(await ui.find({ text: /^Haiku +━+░* +100\.0% · 1 agent · 66\.7k$/ })).toBeDefined()
      expect(await ui.find({ text: /Wave 1 ·/ })).toBeUndefined()
      const { lines, widest } = await drawnWidths(ui)
      expect(widest, lines.find(line => line.length > 66)).toBeLessThanOrEqual(66)
    }
  })

  test('a BLOCKED run shows the full wrapped error and the /swarm-reset hint, every line in budget', async ($, on) => {
    const reason = 'WORKER_ERROR: T1-store: refusing to write an invalid board: $.tasks["T1-store"].current_action: 326 chars exceeds the 120-char limit'
    const blocked = reduceUiState(runningState(), { type: 'SWARM_EVENT', event: { type: 'BLOCKED', at: AT, mission_id: MISSION_ID, reason, code: 'WORKER_ERROR', task_id: 'T1', partial_diff_path: '.swarm/logs/T1.partial.diff' } })
    seed(on, blocked)
    const ui = await $.ui.mount(pane('terminal'))
    expect(await ui.find({ text: /^csv-export · BLOCKED$/ })).toBeDefined()
    const texts = (await ui.findAll({ type: 'Text' })).map(found => found.text)
    expect(texts.join(' ')).toContain('326 chars exceeds the 120-char limit')
    expect(await ui.find({ text: /\/swarm-reset/ })).toBeDefined()
    expect((await drawnWidths(ui)).widest).toBeLessThanOrEqual(66)
  })

  test('the tab buttons and the abort latch drive the stored state at zero tokens', async ($, on) => {
    mock.clock(on, { now: 1_000 })
    seed(on, runningState())
    const ui = await $.ui.mount(pane('terminal'))
    await ui.press({ key: 'tab-TOKENS' })
    expect(await ui.find({ text: /^Per agent$/ })).toBeDefined()
    expect((await ui.find({ type: 'Button', key: 'tab-TOKENS' }))?.text).toBe('▸ 2: Tokens · 66.7k')
    await ui.press({ key: 'tab-PROGRESS' })
    expect(await ui.find({ text: /^Per agent$/ })).toBeUndefined()

    await ui.press({ key: 'wave-toggle-1' })
    expect(await ui.find({ text: /T1 · Build the T1 part/ })).toBeUndefined()
    await ui.press({ key: 'wave-toggle-1' })
    expect(await ui.find({ text: /T1 · Build the T1 part/ })).toBeDefined()

    await ui.press({ key: 'abort' })
    expect(await ui.find({ text: /Press Confirm abort within 4 s/ })).toBeDefined()
    expect((await ui.find({ type: 'Button', key: 'abort' }))?.text).toBe('Confirm abort?')
    await ui.press({ key: 'abort' })
    // No live supervisor in this test: the confirmed abort settles at once.
    expect(await ui.find({ text: /^csv-export · ABORTED$/ })).toBeDefined()
  })

  test('a value stored under an older shape reads as idle', async ($, on) => {
    seed(on, runningState(), 'ui-2')
    const ui = await $.ui.mount(pane('terminal'))
    expect(await ui.find({ text: /No swarm running/ })).toBeDefined()
  })
})
