// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
// Context-window zones: one rule for the pane's gauges and the ledger's cap_status.

import type { LedgerCapStatus, LedgerTier, SwarmContextZone, SwarmTier, SwarmZoneColor } from '../types'

/** Step-context tokens at which a gauge turns WARN, per model family. */
export const WARN_AT: Readonly<Record<SwarmTier, number>> = { haiku: 65_000, sonnet: 100_000, opus: 100_000 }

/** The model family a ledger tier is judged by. */
export function gaugeFamily(tier: LedgerTier): SwarmTier {
  switch (tier) {
    case 'scout':
    case 'haiku':
      return 'haiku'
    case 'sonnet':
      return 'sonnet'
    case 'opus_orchestrator':
    case 'opus_reviewer':
      return 'opus'
  }
}

/**
 * HEALTHY below the family's warn line (or softCap, if lower), WARN up to softCap, WRAP_UP from
 * softCap, CAPPED from hardCap. `softCap === hardCap` (a tier with a hard cap only, like the
 * scout) has no WRAP_UP band. Fails closed (CAPPED) on a non-finite or negative token count or
 * on softCap > hardCap.
 */
export function computeContextZone(
  tier: SwarmTier,
  stepContextTokens: number,
  softCap: number,
  hardCap: number,
): { zone: SwarmContextZone; color: SwarmZoneColor } {
  if (
    !Number.isFinite(stepContextTokens) ||
    stepContextTokens < 0 ||
    !Number.isFinite(softCap) ||
    !Number.isFinite(hardCap) ||
    softCap <= 0 ||
    !(softCap <= hardCap)
  ) {
    return { zone: 'CAPPED', color: 'error' }
  }
  if (stepContextTokens >= hardCap) return { zone: 'CAPPED', color: 'error' }
  if (stepContextTokens >= softCap) return { zone: 'WRAP_UP', color: 'error' }
  if (stepContextTokens >= Math.min(WARN_AT[tier], softCap)) return { zone: 'WARN', color: 'warning' }
  return { zone: 'HEALTHY', color: 'success' }
}

/** A ledger entry's cap_status, from its peak: the worst zone the agent ever reached. */
export function deriveCapStatus(tier: LedgerTier, peakStepContextTokens: number, softCap: number, hardCap: number): LedgerCapStatus {
  switch (computeContextZone(gaugeFamily(tier), peakStepContextTokens, softCap, hardCap).zone) {
    case 'CAPPED':
      return 'HARD_CAPPED'
    case 'WRAP_UP':
      return 'SOFT_CAPPED'
    case 'WARN':
      return 'WARN'
    case 'HEALTHY':
      return 'OK'
  }
}
