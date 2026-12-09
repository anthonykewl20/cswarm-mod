import type { ElementTable, RenderElement } from 'claude-code'

import type { SwarmTab, SwarmUiState } from '../types'
import {
  formatStatusLine,
  isAbortable,
  paneFooterLines,
  paneHeaderLines,
  paneBodyLines,
  paneIdleLines,
  paneTabLabels,
} from '../shared/ui-state'
import type { PaneLine } from '../shared/ui-state'

export const DASHBOARD_PANE_ID = 'cswarm-dashboard'

/** What the pane's buttons do; register.ts binds them to `$`. Every one costs zero model tokens. */
export type DashboardActions = {
  selectTab: (tab: SwarmTab) => Promise<unknown>
  toggleWave: (waveNumber: number) => Promise<unknown>
  hide: () => Promise<unknown>
  pressAbort: () => Promise<unknown>
}

export type DashboardPlacement = 'dock' | 'inline' | 'widget' | 'full'

/**
 * The dashboard pane's tree. Every line of text comes from the pure builders in
 * shared/ui-state.ts, which keep each one within PANE_TEXT_WIDTH (64) columns, so nothing is
 * clipped at the 72-column pane's right edge. Buttons carry bare labels: the terminal draws the
 * `[ ]` itself. Theme keys only (`claude`, `success`, `warning`, `error`) and `dimColor`, and no
 * background fills, so it follows the person's theme.
 */
export function renderDashboard(
  elements: ElementTable,
  state: SwarmUiState,
  _bodyColumns: number,
  actions: DashboardActions,
  placement: DashboardPlacement = 'dock',
): RenderElement {
  const { Box, Text, Button } = elements

  if (placement === 'widget') {
    return <Text wrap="truncate">{formatStatusLine(state) ?? 'cswarm · idle'}</Text>
  }

  const line = (item: PaneLine) =>
    item.waveToggle !== undefined ? (
      <Button
        key={item.key}
        plain
        label={item.text}
        dimColor={item.dim === true}
        onPress={() => actions.toggleWave(item.waveToggle as number)}
      />
    ) : (
      <Text
        key={item.key}
        wrap="truncate"
        bold={item.bold === true}
        dimColor={item.dim === true}
        {...(item.tone !== undefined ? { color: item.tone } : {})}
      >
        {item.text === '' ? ' ' : item.text}
      </Text>
    )

  const labels = paneTabLabels(state)
  const tabs = (
    <Box flexDirection="row" gap={1}>
      <Button key="tab-PROGRESS" label={labels.progress} hotkey="1" onPress={() => actions.selectTab('PROGRESS')} />
      <Button key="tab-TOKENS" label={labels.tokens} hotkey="2" onPress={() => actions.selectTab('TOKENS')} />
    </Box>
  )

  if (state.phase === 'IDLE') {
    const idle = paneIdleLines(state)
    return (
      <Box flexDirection="column" paddingLeft={1} paddingRight={1}>
        {idle.head.map(line)}
        {tabs}
        <Box flexDirection="column">{idle.body.map(line)}</Box>
        <Box flexDirection="row" gap={1}>
          <Button key="hide" label="Hide (Esc)" onPress={() => actions.hide()} />
        </Box>
      </Box>
    )
  }

  // Windowed to the pane's 20 inner rows: a 20-task, 8-wave milestone never pushes the header or
  // the Abort button out of view.
  const body = paneBodyLines(state)

  return (
    <Box flexDirection="column" paddingLeft={1} paddingRight={1}>
      <Box flexDirection="column">{paneHeaderLines(state).map(line)}</Box>
      {tabs}
      <Box flexDirection="column" overflowY="scroll">
        {body.map(line)}
      </Box>
      {paneFooterLines(state).map(line)}
      <Box flexDirection="row" gap={1}>
        <Button key="hide" label="Hide (Esc)" onPress={() => actions.hide()} />
        {isAbortable(state) && <Button key="abort" label={state.confirmingAbort ? 'Confirm abort?' : 'Abort'} onPress={() => actions.pressAbort()} />}
      </Box>
    </Box>
  )
}
