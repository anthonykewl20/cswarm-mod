import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ORCHESTRATOR_FREEZE_TURN, ORCHESTRATOR_MAX_TURNS } from '../shared/task-audit'
import { PANE_OPEN_SIZE } from '../shared/ui-state'
import { ORCHESTRATOR_SYSTEM_PROMPT } from '../supervisor/prompts'

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
const svg = readFileSync(new URL('../docs/assets/wakeup-and-proof-report.svg', import.meta.url), 'utf8')

describe('P2-16: docs match code ($0)', () => {
  it('P2-16a: every README pane size equals the registered PANE_OPEN_SIZE', () => {
    const want = `${PANE_OPEN_SIZE.columns}x${PANE_OPEN_SIZE.rows}`
    const sizes = [...readme.matchAll(/\b(72x\d+)\b/g)].map(m => m[1])
    expect(sizes.length).toBeGreaterThan(0)
    for (const size of sizes) expect(size).toBe(want)
  })

  it('P2-16b: README alt text matches the SVG wake-up line and has no stale "4 of 4"', () => {
    expect(readme).not.toMatch(/4 of 4 outcomes proven/)
    expect(svg).toContain('4/4 outcomes proven, 1 wave, 1 commit')
    expect(readme).toContain('4/4 outcomes proven, 1 wave, 1 commit')
  })

  it('P2-16c: orchestrator prompt turn counts equal the constants', () => {
    const turns = [...ORCHESTRATOR_SYSTEM_PROMPT.matchAll(/at most (\d+) turns/g)].map(m => Number(m[1]))
    expect(turns).toEqual([ORCHESTRATOR_MAX_TURNS])
    const freeze = [...ORCHESTRATOR_SYSTEM_PROMPT.matchAll(/from turn (\d+) only/g)].map(m => Number(m[1]))
    expect(freeze).toEqual([ORCHESTRATOR_FREEZE_TURN])
  })
})
