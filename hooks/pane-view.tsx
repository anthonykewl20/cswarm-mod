import type { ElementTable, RenderElement } from 'claude-code'

import type { SwarmActiveAgent, SwarmTab, SwarmUiState, TaskProgressRecord } from '../types'
import {
  LEDGER_COLUMNS,
  WAVE_STEPS,
  alignColumns,
  computeRunTokenSummary,
  formatGaugeBar,
  formatPercent,
  formatStatusLine,
  formatTokens,
  isAbortable,
  ledgerTableRows,
  wavePhaseLabel,
  waveStepIndex,
} from '../shared/ui-state'

export const DASHBOARD_PANE_ID = 'cswarm-dashboard'

/** What the pane's buttons do; register.ts binds them to `$`. Every one costs zero model tokens. */
export type DashboardActions = {
  selectTab: (tab: SwarmTab) => Promise<unknown>
  toggleWave: (waveNumber: number) => Promise<unknown>
  hide: () => Promise<unknown>
  pressAbort: () => Promise<unknown>
}

export type DashboardPlacement = 'dock' | 'inline' | 'widget' | 'full'

const TIER_SHORT: Readonly<Record<SwarmActiveAgent['tier'], string>> = {
  scout: 'scout',
  haiku: 'haiku',
  sonnet: 'sonnet',
  opus_orchestrator: 'opus',
  opus_reviewer: 'opus',
}

type TaskMark = { mark: string; color?: 'success' | 'warning' | 'error' | 'claude'; dim?: true }

function taskMark(status: TaskProgressRecord['status']): TaskMark {
  switch (status) {
    case 'DONE':
      return { mark: '[x]', color: 'success' }
    case 'ACTIVE':
    case 'VERIFYING':
    case 'FIXING':
      return { mark: '[~]', color: 'claude' }
    case 'QUEUED':
      return { mark: '[ ]', dim: true }
    case 'NEED_CONTEXT':
    case 'SOFT_CAPPED':
      return { mark: '[?]', color: 'warning' }
    case 'HARD_CAPPED':
    case 'FAILED':
    case 'ABORTED':
      return { mark: '[!]', color: 'error' }
  }
}

/**
 * The dashboard pane's tree: a pinned header (mission, branch, overall progress, the two tab
 * buttons), the active tab in the one scrolling Box, and a pinned row of actions. Theme keys
 * only (`claude`, `success`, `warning`, `error`) and `dimColor`, so it follows the person's theme.
 */
export function renderDashboard(
  elements: ElementTable,
  state: SwarmUiState,
  bodyColumns: number,
  actions: DashboardActions,
  placement: DashboardPlacement = 'dock',
): RenderElement {
  const { Box, Text, Button, Progress } = elements

  if (placement === 'widget') {
    return <Text wrap="truncate">{formatStatusLine(state) ?? 'cswarm · idle'}</Text>
  }

  if (state.phase === 'IDLE') {
    const idleTab = (tab: SwarmTab, hotkey: string, text: string) => (
      <Button
        key={`tab-${tab}`}
        label={`${state.activeTab === tab ? '▸ ' : ''}[ ${hotkey}: ${text} ]`}
        hotkey={hotkey}
        onPress={() => actions.selectTab(tab)}
      />
    )
    return (
      <Box flexDirection="column">
        <Text bold color="claude">cswarm · ready</Text>
        <Text dimColor>No swarm running. /swarm starts one.</Text>
        <Box flexDirection="row" gap={1}>
          {idleTab('PROGRESS', '1', 'Live Progress')}
          {idleTab('TOKENS', '2', 'Token Ledger')}
        </Box>
        <Box flexDirection="column">
          <Text bold>{state.activeTab === 'TOKENS' ? 'Token Ledger: empty until a swarm runs' : 'Live Progress: waiting for a mission'}</Text>
          <Text dimColor>Context caps per agent (soft/hard):</Text>
          <Text>  Haiku 80k/95k · Sonnet &amp; Opus 120k/150k · Scout 40k</Text>
          <Text dimColor>Quick start: /swarm &lt;goal&gt;</Text>
        </Box>
        <Box flexDirection="row" gap={1}>
          <Button key="hide" label="Hide (Esc)" onPress={() => actions.hide()} />
        </Box>
      </Box>
    )
  }

  const summary = computeRunTokenSummary(state.agentLedger, state.deterministicSteps)
  const { completedTasks, totalTasks, percent } = state.overallProgress
  const waveText = state.currentWave > 0 ? ` · Wave ${state.currentWave} of ${Math.max(state.totalWaves, state.currentWave)}` : ''
  const barWidth = Math.max(6, Math.min(24, bodyColumns - 30))

  const tabButton = (tab: SwarmTab, hotkey: string, text: string) => (
    <Button
      key={`tab-${tab}`}
      label={`${state.activeTab === tab ? '▸ ' : ''}${hotkey}: ${text}`}
      hotkey={hotkey}
      onPress={() => actions.selectTab(tab)}
    />
  )

  const header = (
    <Box flexDirection="column">
      <Text bold color="claude" wrap="truncate">
        cswarm · {state.missionId ?? 'mission'} · {state.phase}
      </Text>
      {state.stagingBranch !== null && <Text dimColor wrap="truncate">branch {state.stagingBranch}</Text>}
      <Progress
        label="Mission progress"
        value={percent}
        max={100}
        valueText={`${percent}% · ${completedTasks}/${totalTasks} tasks${waveText}`}
        color="claude"
      />
      <Box flexDirection="row" gap={1}>
        {tabButton('PROGRESS', '1', 'Live Progress')}
        {tabButton('TOKENS', '2', `Token Ledger (${formatTokens(summary.grandTotal)})`)}
      </Box>
      {state.attention !== null && (
        <Text color={state.phase === 'BLOCKED' ? 'error' : 'warning'} wrap="truncate">
          {state.attention}
        </Text>
      )}
      {state.pendingApproval !== null && (
        <Text color={state.pendingApproval.status === 'STALE_ON_EDIT' ? 'error' : 'warning'} wrap="truncate">
          {state.pendingApproval.status === 'PENDING_APPROVAL'
            ? `Awaiting approval of ${state.pendingApproval.missionId}: /approve, or reply to modify`
            : state.pendingApproval.status === 'APPROVED'
              ? `${state.pendingApproval.missionId} approved: launching`
              : 'Proposal is stale after your edit: re-propose before /approve'}
        </Text>
      )}
    </Box>
  )

  const body = state.activeTab === 'PROGRESS' ? progressTab() : tokensTab()

  const footer = (
    <Box flexDirection="row" gap={1}>
      <Button key="hide" label="Hide (Esc)" onPress={() => actions.hide()} />
      <Button
        key="switch-tab"
        label={state.activeTab === 'PROGRESS' ? 'Token Ledger' : 'Live Progress'}
        onPress={() => actions.selectTab(state.activeTab === 'PROGRESS' ? 'TOKENS' : 'PROGRESS')}
      />
      {isAbortable(state) && (
        <Button key="abort" label={state.confirmingAbort ? '[Confirm Abort?]' : 'Abort Swarm'} onPress={() => actions.pressAbort()} />
      )}
    </Box>
  )

  return (
    <Box flexDirection="column">
      {header}
      <Box flexDirection="column" overflowY="scroll">
        {body}
      </Box>
      {state.confirmingAbort && <Text color="error">Press [Confirm Abort?] within 4 s to stop every agent; any other action cancels.</Text>}
      {footer}
    </Box>
  )

  function progressTab(): RenderElement {
    const current = state.waves.find(wave => wave.waveNumber === state.currentWave)
    const step = current !== undefined ? waveStepIndex(current.phase) : 0
    const { oc, inv, pr } = state.anchorProgress

    return (
      <Box flexDirection="column">
        {state.waves.length > 0 && (
          <Text wrap="truncate">
            {state.waves.map((wave, index) => {
              const isCurrent = wave.waveNumber === state.currentWave
              const mark = wave.phase === 'MERGED' ? '✓' : wave.phase === 'BLOCKED' ? '!' : isCurrent ? '●' : '○'
              const color = wave.phase === 'MERGED' ? 'success' : wave.phase === 'BLOCKED' ? 'error' : isCurrent ? 'claude' : undefined
              return (
                <Text key={`chain-${wave.waveNumber}`} bold={isCurrent} dimColor={color === undefined} {...(color !== undefined ? { color } : {})}>
                  {index > 0 ? ' → ' : ''}W{wave.waveNumber} {mark}
                </Text>
              )
            })}
          </Text>
        )}
        {current !== undefined && (
          <Text wrap="truncate">
            {WAVE_STEPS.map((label, index) => {
              const number = index + 1
              const isDone = step > number
              const isOn = step === number
              return (
                <Text
                  key={`step-${number}`}
                  bold={isOn}
                  dimColor={!isDone && !isOn}
                  {...(isDone ? { color: 'success' as const } : isOn ? { color: 'claude' as const } : {})}
                >
                  {index > 0 ? ' → ' : ''}
                  {number}. {label}
                  {isOn && current.phase === 'FIXING' ? ' (fixing)' : ''}
                </Text>
              )
            })}
            {current.phase === 'BLOCKED' ? <Text color="error"> · blocked</Text> : null}
          </Text>
        )}
        <Text dimColor wrap="truncate">
          OC {oc.done}/{oc.total} · INV {inv.done}/{inv.total} · PR {pr.done}/{pr.total} · review {state.reviewCycle.current}/{state.reviewCycle.max}
        </Text>

        {state.activeAgents.length > 0 && <Text bold>Active agents</Text>}
        {state.activeAgents.map(agent => (
          <Box key={`agent-${agent.agentRunId}`} flexDirection="column">
            <Text wrap="truncate">
              <Text bold>{agent.agentRunId}</Text>
              <Text dimColor> · {TIER_SHORT[agent.tier]} · </Text>
              {agent.taskId !== null ? `${agent.taskId} ${agent.title}` : agent.title}
            </Text>
            <Text dimColor wrap="truncate">
              {'  '}
              {agent.currentAction ?? 'working'}
              {agent.currentFile !== null ? ` · ${agent.currentFile}` : ''} · turn {agent.turn}
              {agent.maxTurns !== null ? `/${agent.maxTurns}` : ''}
            </Text>
            <Text color={agent.gauge.color} wrap="truncate">
              {'  '}
              {formatGaugeBar(agent.gauge, barWidth)} {formatTokens(agent.gauge.stepContextTokens)}/{formatTokens(agent.gauge.hardCap)}{' '}
              {agent.gauge.zone}
            </Text>
          </Box>
        ))}

        {state.waves.length > 0 && <Text bold>Tasks</Text>}
        {state.waves.map(wave => {
          const isOpen = state.expandedWaves.includes(wave.waveNumber)
          const tasks = state.tasksByWave[String(wave.waveNumber)] ?? []
          const done = tasks.filter(task => task.status === 'DONE').length
          return (
            <Box key={`wave-${wave.waveNumber}`} flexDirection="column">
              <Button
                key={`wave-toggle-${wave.waveNumber}`}
                label={`${isOpen ? '▾' : '▸'} Wave ${wave.waveNumber} · ${wavePhaseLabel(wave.phase)} · ${done}/${tasks.length}`}
                onPress={() => actions.toggleWave(wave.waveNumber)}
              />
              {isOpen &&
                tasks.map(task => {
                  const mark = taskMark(task.status)
                  return (
                    <Text key={`task-${task.task_id}`} wrap="truncate">
                      {'  '}
                      <Text {...(mark.color !== undefined ? { color: mark.color } : {})} dimColor={mark.dim === true}>
                        {mark.mark}
                      </Text>{' '}
                      {task.task_id} {task.title}
                      <Text dimColor>
                        {' '}
                        · {task.tier} {task.worker_id} · {task.status}
                      </Text>
                    </Text>
                  )
                })}
            </Box>
          )
        })}
      </Box>
    )
  }

  function tokensTab(): RenderElement {
    const table = alignColumns([[...LEDGER_COLUMNS], ...ledgerTableRows(state.agentLedger)])
    const tiers = [
      ['Opus', summary.byTier.opus],
      ['Sonnet', summary.byTier.sonnet],
      ['Haiku', summary.byTier.haiku],
    ] as const
    const shareWidth = Math.max(6, Math.min(20, bodyColumns - 40))

    return (
      <Box flexDirection="column">
        <Text bold>Whole run</Text>
        <Text wrap="truncate">
          Grand Total <Text bold>{formatTokens(summary.grandTotal)}</Text> · Fresh In {formatTokens(summary.freshInput)} · Cache Read{' '}
          {formatTokens(summary.cacheRead)} ({formatPercent(summary.cacheHitRatio * 100)} hit)
        </Text>
        <Text wrap="truncate">
          Cache Write {formatTokens(summary.cacheWrite)} · Output {formatTokens(summary.output)} ·{' '}
          <Text {...(summary.capBreaches > 0 ? { color: 'warning' as const } : {})}>Cap Breaches {summary.capBreaches}</Text> · Zero-token steps{' '}
          {summary.deterministicSteps}
        </Text>

        <Text bold>Per-agent ledger</Text>
        {state.agentLedger.length === 0 ? (
          <Text dimColor>No agent has run yet.</Text>
        ) : (
          <Box flexDirection="column" overflowX="scroll">
            {table.map((cells, index) => (
              <Text key={index === 0 ? 'ledger-header' : `ledger-${state.agentLedger[index - 1]?.agent_run_id ?? index}`} bold={index === 0} wrap="truncate">
                {cells.join('  ')}
              </Text>
            ))}
          </Box>
        )}

        <Text bold>Tier subtotals</Text>
        {tiers.map(([name, tier]) => (
          <Text key={`tier-${name}`} wrap="truncate">
            {name.padEnd(7)}
            <Text color="claude">{formatGaugeBar({ stepContextTokens: tier.sharePercent, hardCap: 100 }, shareWidth)}</Text>{' '}
            {formatPercent(tier.sharePercent)} · {tier.agents} agent{tier.agents === 1 ? '' : 's'} · {formatTokens(tier.total)}
          </Text>
        ))}
      </Box>
    )
  }
}
