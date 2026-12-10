import type { ElementTable, RenderElement } from 'claude-code'

import type { SwarmTab, SwarmUiState } from '../types'
import { PANE_INNER_ROWS, formatStatusLine, paneFrameLines, paneTextWidth, phaseBadge, paneTabLabels, showsAbortButton, showsPlanButtons } from '../shared/ui-state'
import type { GovernanceMode, PaneLine } from '../shared/ui-state'

export const DASHBOARD_PANE_ID = 'cswarm-dashboard'

/** What the pane's buttons do; register.ts binds them to `$`. Every one costs zero model tokens. */
export type DashboardActions = {
  selectTab: (tab: SwarmTab) => Promise<unknown>
  toggleWave: (waveNumber: number) => Promise<unknown>
  hide: () => Promise<unknown>
  pressAbort: () => Promise<unknown>
  /** v0.1.16 Plan Preview: the same 0-token launch as /approve. */
  approve: () => Promise<unknown>
  /** v0.1.16 Plan Preview: drop the unapproved plan; the pane returns to Ready. */
  dismiss: () => Promise<unknown>
}

export type DashboardPlacement = 'dock' | 'inline' | 'widget' | 'full'

/**
 * The dashboard pane's tree: exactly the rows `paneFrameLines` lays out (v0.1.16), so the head,
 * the tab row and the button row sit on the same rows in every state. Every line of text comes
 * from the pure builders in shared/ui-state.ts, which keep each one within PANE_TEXT_WIDTH (64)
 * columns of the 72-column pane. Buttons carry bare labels: the terminal draws the `[ ]` itself.
 * Theme keys only (`claude`, `success`, `warning`, `error`), `dimColor` and Button `variant`, and
 * no background fills, so it follows the person's theme: a bold title, muted metadata, and the
 * accent only on the active tab and the primary button (Approve while a plan is staged). An
 * inline box (`bodyRows` < 20) keeps its first rows and says how many lines it elided. A body
 * narrower than 66 columns refits every line to it (v0.1.16): the rule is redrawn exactly, status
 * words stay whole, and nothing is left for the terminal to cut with `...`.
 */
export function renderDashboard(
  elements: ElementTable,
  state: SwarmUiState,
  bodyColumns: number,
  actions: DashboardActions,
  placement: DashboardPlacement = 'dock',
  bodyRows?: number,
  governance: GovernanceMode = 'auto',
): RenderElement {
  const { Box, Text, Button } = elements

  if (placement === 'widget') {
    return <Text wrap="truncate">{formatStatusLine(state) ?? `Swarm · ${phaseBadge(state)}`}</Text>
  }

  const labels = paneTabLabels(state)
  const tab = (id: SwarmTab, label: string, hotkey: string) =>
    state.activeTab === id ? (
      <Button key={`tab-${id}`} label={label} hotkey={hotkey} variant="primary" onPress={() => actions.selectTab(id)} />
    ) : (
      <Button key={`tab-${id}`} label={label} hotkey={hotkey} dimColor onPress={() => actions.selectTab(id)} />
    )

  const row = (item: PaneLine) => {
    if (item.key === 'tabs')
      return (
        <Box key="tabs" flexDirection="row" gap={2}>
          {tab('PROGRESS', labels.progress, '1')}
          {tab('TOKENS', labels.tokens, '2')}
        </Box>
      )
    if (item.key === 'buttons')
      return (
        <Box key="buttons" flexDirection="row" gap={2}>
          {showsPlanButtons(state) && <Button key="approve" label="Approve" variant="primary" onPress={() => actions.approve()} />}
          {showsPlanButtons(state) && <Button key="dismiss" label="Dismiss" dimColor onPress={() => actions.dismiss()} />}
          <Button key="hide" label="Hide (Esc)" dimColor={showsPlanButtons(state)} onPress={() => actions.hide()} />
          {showsAbortButton(state) && <Button key="abort" label={state.confirmingAbort ? 'Confirm abort?' : 'Abort'} onPress={() => actions.pressAbort()} />}
        </Box>
      )
    if (item.waveToggle !== undefined)
      return <Button key={item.key} plain label={item.text} dimColor={item.dim === true} onPress={() => actions.toggleWave(item.waveToggle as number)} />
    return (
      <Text key={item.key} wrap="truncate" bold={item.bold === true} dimColor={item.dim === true} {...(item.tone !== undefined ? { color: item.tone } : {})}>
        {item.text === '' ? ' ' : item.text}
      </Text>
    )
  }

  const rows = placement === 'inline' && bodyRows !== undefined && Number.isFinite(bodyRows) ? Math.max(3, Math.min(PANE_INNER_ROWS, Math.floor(bodyRows))) : PANE_INNER_ROWS
  return (
    <Box flexDirection="column" paddingLeft={1} paddingRight={1}>
      {paneFrameLines(state, rows, governance, paneTextWidth(bodyColumns)).map(row)}
    </Box>
  )
}
