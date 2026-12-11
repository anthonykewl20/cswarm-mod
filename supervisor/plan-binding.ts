// v0.1.16 audit P0-2 (r2): the signed plan binding. When plan_waves, a re-plan or the engine's own
// re-measure accepts a packet, `.swarm/plan-binding.json` records per task the sha256 of the
// canonical packet (every field but receipt_hash), its card hash and the accepted receipt_hash,
// each entry HMAC-signed with the receipt key. Any later edit or receipt swap fails verification.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { validateTaskPacket } from '../shared/schemas'
import type { TaskPacket } from '../shared/schemas'
import { CswarmError, hexDigestsEqual, hmacSha256Hex, readReceiptKey, sha256Hex, specCardSha256, writeFileAtomic } from './support'

type BindingEntry = { packet_sha256: string; spec_card_sha256: string; receipt_hash: string; hmac: string }
type BindingFile = { schema_version: 1; tasks: Record<string, BindingEntry> }

export const PLAN_BINDING_FILE = 'plan-binding.json'

export function planBindingPath(repoRoot: string): string {
  return join(repoRoot, '.swarm', PLAN_BINDING_FILE)
}

/** sha256 of the canonical (validated) packet without its receipt_hash. */
export function packetSha256(packet: TaskPacket): string {
  const verdict = validateTaskPacket(packet)
  const { receipt_hash: _receipt, ...rest } = verdict.ok ? verdict.value : packet
  return sha256Hex(canonicalJson(rest))
}

function entryHmac(keyHex: string, taskId: string, entry: Omit<BindingEntry, 'hmac'>): string {
  return hmacSha256Hex(keyHex, canonicalJson({ task_id: taskId, packet_sha256: entry.packet_sha256, spec_card_sha256: entry.spec_card_sha256, receipt_hash: entry.receipt_hash }))
}

function readBinding(repoRoot: string): BindingFile | undefined {
  try {
    const parsed = JSON.parse(readFileSync(planBindingPath(repoRoot), 'utf8')) as Partial<BindingFile>
    if (parsed.schema_version !== 1 || typeof parsed.tasks !== 'object' || parsed.tasks === null || Array.isArray(parsed.tasks)) return undefined
    return parsed as BindingFile
  } catch {
    return undefined
  }
}

/** Binds `packets` as accepted; `reset` (a fresh plan) drops every other entry. Callers hold the board lock. */
export function bindPlannedPackets(repoRoot: string, packets: readonly TaskPacket[], options: { reset?: boolean } = {}): void {
  const keyHex = readReceiptKey(repoRoot)
  const tasks: Record<string, BindingEntry> = options.reset === true ? {} : { ...(readBinding(repoRoot)?.tasks ?? {}) }
  for (const packet of packets) {
    const entry = { packet_sha256: packetSha256(packet), spec_card_sha256: specCardSha256(packet.spec_card), receipt_hash: packet.receipt_hash }
    tasks[packet.task_id] = { ...entry, hmac: entryHmac(keyHex, packet.task_id, entry) }
  }
  writeFileAtomic(planBindingPath(repoRoot), `${canonicalJson({ schema_version: 1, tasks })}\n`)
}

/**
 * Throws unless `packet` is exactly the packet last bound for its task, with the bound receipt:
 * a different card is RECEIPT_SPEC_CARD_TAMPERED; any other difference (field, receipt swap,
 * missing or unsigned binding) is MANIFEST_RECEIPT_MISMATCH.
 */
export function verifyPlanBinding(repoRoot: string, packet: TaskPacket): void {
  const id = packet.task_id
  const entry = readBinding(repoRoot)?.tasks[id]
  const signed =
    entry !== undefined &&
    typeof entry.hmac === 'string' &&
    hexDigestsEqual(entry.hmac, entryHmac(readReceiptKey(repoRoot), id, { packet_sha256: String(entry.packet_sha256), spec_card_sha256: String(entry.spec_card_sha256), receipt_hash: String(entry.receipt_hash) }))
  if (!signed) {
    throw new CswarmError('MANIFEST_RECEIPT_MISMATCH', `task ${id}: no signed plan binding in .swarm/${PLAN_BINDING_FILE} (planned before v0.1.16, or the binding was edited)`)
  }
  if (entry.spec_card_sha256 !== specCardSha256(packet.spec_card)) {
    throw new CswarmError('RECEIPT_SPEC_CARD_TAMPERED', `task ${id}: spec_card differs from the card plan_waves accepted (edited, added or removed after planning)`)
  }
  if (entry.packet_sha256 !== packetSha256(packet)) {
    throw new CswarmError('MANIFEST_RECEIPT_MISMATCH', `task ${id}: the packet differs from the one plan_waves accepted (a field was edited after planning)`)
  }
  if (entry.receipt_hash !== packet.receipt_hash) {
    throw new CswarmError('MANIFEST_RECEIPT_MISMATCH', `task ${id}: receipt ${packet.receipt_hash} is not the receipt plan_waves accepted (${entry.receipt_hash})`)
  }
}
