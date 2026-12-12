// FIX-LIVE-3d: the inline-pane sweep (rows 3..24 x body columns 26..96 x {small, busy} plan x
// {none, breaking, no-verify, both}). No imports: the builders come in as an argument, so the same
// sweep runs against a `git archive 58f2307` copy to make the no-warning baseline.
import type { SwarmPlanPreview, SwarmUiState } from '../types'
import type { GovernanceMode, PaneLine } from '../shared/ui-state'

export type SweepBuilders = {
  initialUiState: () => SwarmUiState
  paneFrameLines: (state: SwarmUiState, rows?: number, governance?: GovernanceMode, width?: number) => PaneLine[]
  paneTextWidth: (bodyColumns: number | undefined) => number
}

export type SweepFlags = 'none' | 'breaking' | 'no-verify' | 'both'
export type SweepCase = { plan: 'small' | 'busy'; flags: SweepFlags; rows: number; columns: number; width: number; state: SwarmUiState }

export const SWEEP_ROWS = Array.from({ length: 22 }, (_, index) => index + 3)
/** paneTextWidth never goes under 24 text columns: a 26-column host body. */
export const SWEEP_COLUMNS = Array.from({ length: 96 - 26 + 1 }, (_, index) => index + 26)
export const SWEEP_FLAGS: SweepFlags[] = ['none', 'breaking', 'no-verify', 'both']

const long = (n: number) => `${'word '.repeat(40)}${n}`.trim()
const SMALL: SwarmPlanPreview = {
  missionId: 'm-sweep',
  goal: 'createBucket defaults to a capacity of 5 instead of 10',
  files: ['src/rate-limiter.js', 'test/rate-limiter.test.js'],
  checks: ['createBucket() has a capacity of 5'],
  guards: ['dispatcher keeps working'],
  verify: ['node --test test/*.test.js'],
  verificationDisabled: false,
}
const BUSY: SwarmPlanPreview = {
  ...SMALL,
  goal: long(0),
  files: ['a', 'b', 'c', 'd', 'e'],
  checks: [1, 2, 3, 4, 5].map(long),
  verify: ['a', 'b', 'c', 'd'],
  guards: [1, 2, 3].map(long),
}

export function sweepState(b: SweepBuilders, plan: 'small' | 'busy', flags: SweepFlags): SwarmUiState {
  const base = plan === 'small' ? SMALL : BUSY
  const preview: SwarmPlanPreview = {
    ...base,
    verificationDisabled: flags === 'no-verify' || flags === 'both',
    ...(flags === 'breaking' || flags === 'both' ? { breakingTestEdits: true } : {}),
  }
  return {
    ...b.initialUiState(),
    phase: 'MISSION_PROPOSED',
    planPreview: preview,
    pendingApproval: { missionId: 'm-sweep', anchorHash: 'a'.repeat(64), missionHash: 'b'.repeat(64), baseCommit: 'c'.repeat(40), status: 'PENDING_APPROVAL', proposedTurn: 1, approvedVia: null },
  } as SwarmUiState
}

export function* sweepCases(b: SweepBuilders, flagSet: SweepFlags[] = SWEEP_FLAGS): Generator<SweepCase> {
  for (const plan of ['small', 'busy'] as const)
    for (const flags of flagSet) {
      const state = sweepState(b, plan, flags)
      for (const rows of SWEEP_ROWS) for (const columns of SWEEP_COLUMNS) yield { plan, flags, rows, columns, width: b.paneTextWidth(columns), state }
    }
}

/** The frame exactly as the pane draws it, serialized with every line property. */
export function sweepFrame(b: SweepBuilders, c: SweepCase): string {
  return JSON.stringify(b.paneFrameLines(c.state, c.rows, 'auto', c.width))
}

// FIX-LIVE-3e (judge-3d M1): the same plans on every tab and in every plan state, rows 0..30 x
// text widths 24..64 (body columns 26..66).
export type SweepTab = 'PROGRESS' | 'TOKENS'
export type SweepPlanState = 'pending' | 'approved' | 'no-preview' | 'stale'
export type AllTabCase = { plan: 'small' | 'busy'; flags: SweepFlags; tab: SweepTab; planState: SweepPlanState; rows: number; columns: number; width: number; state: SwarmUiState }

export const ALL_TAB_ROWS = Array.from({ length: 31 }, (_, index) => index)
export const ALL_TAB_COLUMNS = Array.from({ length: 66 - 26 + 1 }, (_, index) => index + 26)
export const SWEEP_TABS: SweepTab[] = ['PROGRESS', 'TOKENS']
export const SWEEP_PLAN_STATES: SweepPlanState[] = ['pending', 'approved', 'no-preview', 'stale']

export function allTabState(b: SweepBuilders, plan: 'small' | 'busy', flags: SweepFlags, tab: SweepTab, planState: SweepPlanState): SwarmUiState {
  const staged = sweepState(b, plan, flags)
  const pending = staged.pendingApproval as NonNullable<SwarmUiState['pendingApproval']>
  const status = planState === 'approved' ? 'APPROVED' : planState === 'stale' ? 'STALE_ON_EDIT' : 'PENDING_APPROVAL'
  return {
    ...staged,
    activeTab: tab,
    planPreview: planState === 'no-preview' ? null : staged.planPreview,
    pendingApproval: { ...pending, status, approvedVia: planState === 'approved' ? 'fast_track' : null },
  } as SwarmUiState
}

export function* allTabCases(b: SweepBuilders, flagSet: SweepFlags[] = SWEEP_FLAGS, tabs: SweepTab[] = SWEEP_TABS, planStates: SweepPlanState[] = SWEEP_PLAN_STATES): Generator<AllTabCase> {
  for (const plan of ['small', 'busy'] as const)
    for (const flags of flagSet)
      for (const tab of tabs)
        for (const planState of planStates) {
          const state = allTabState(b, plan, flags, tab, planState)
          for (const rows of ALL_TAB_ROWS) for (const columns of ALL_TAB_COLUMNS) yield { plan, flags, tab, planState, rows, columns, width: b.paneTextWidth(columns), state }
        }
}
