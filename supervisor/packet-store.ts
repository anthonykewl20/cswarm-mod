// v0.1.16 audit P0-2 (r4): the one place task packets are read and written. `.swarm/task-packets.json`
// is never parsed anywhere else (spec P0-2ai greps for it). loadVerifiedPackets returns packets only
// after checking every one against its HMAC-signed receipt (manifest, spec_card_sha256) and against
// `.swarm/plan-binding.json`, whose entries are HMAC-signed over the mission id and the board's
// plan_generation; writeBoundPackets is the only writer: it bumps plan_generation on the board it is
// given and binds exactly the packets it writes. A packet edited, swapped, replayed from another
// mission or from before a re-plan, or left over from a removed task fails closed.
// v0.2 #226 (design §3.2): the packets + binding and the board are two commit points. Before it
// writes generation N+1, the writer keeps the pair signed for generation N as `.prev`, and writes the
// new binding before the new packets; the reader takes the pair whose binding declares the board's
// mission and generation. A SIGKILL before the board write leaves the board at N with its pair
// intact. Selection reads only the declared identity: every entry is still verified as before.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { canonicalJson } from '../shared/canonical'
import { dropUnknownFields, extractBudgetManifestPayload, receiptSignedPayload, validateBudgetReceipt, validateTaskPacket } from '../shared/schemas'
import type { BoardState, BudgetManifestPayload, BudgetReceipt, TaskPacket } from '../shared/schemas'
import { inspectBoard, readBoard } from './board-store'
import { CswarmError, errnoOf, hexDigestsEqual, hmacSha256Hex, messageOf, readReceiptKey, sha256Hex, specCardSha256, editSlicesSha256, writeFileAtomic } from './support'

export type TaskPacketsFile = { base_commit: string; packets: TaskPacket[] }
/** What loadVerifiedPackets returns: every packet with the receipt it was verified against. */
export type VerifiedPackets = TaskPacketsFile & { receipts: ReadonlyMap<string, BudgetReceipt> }
type PlanIdentity = { mission_id: string; plan_generation: number }
type BindingEntry = { packet_sha256: string; spec_card_sha256: string; receipt_hash: string; hmac: string }

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** Path of the packets file, for the attack harness (e2e-smoke) and diagnostics only. */
export function taskPacketsPath(repoRoot: string): string {
  return join(repoRoot, '.swarm', 'task-packets.json')
}

function planBindingPath(repoRoot: string): string {
  return join(repoRoot, '.swarm', 'plan-binding.json')
}

/** A packets file and the binding written with it: the current pair, or the one kept from the generation before. */
type PlanFiles = { packets: string; binding: string }

const currentFiles = (repoRoot: string): PlanFiles => ({ packets: taskPacketsPath(repoRoot), binding: planBindingPath(repoRoot) })
const previousFiles = (repoRoot: string): PlanFiles => ({ packets: join(repoRoot, '.swarm', 'task-packets.prev.json'), binding: join(repoRoot, '.swarm', 'plan-binding.prev.json') })

/** Whether the binding at `path` declares `identity` (not whether its entries verify: checkBinding does that). */
function declares(path: string, identity: PlanIdentity): boolean {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { mission_id?: unknown; plan_generation?: unknown }
    return parsed.mission_id === identity.mission_id && parsed.plan_generation === identity.plan_generation
  } catch {
    return false
  }
}

/**
 * The pair for `identity`: the current one unless only the kept one declares it (a kill between the
 * writer and the board write left the current pair a generation ahead). Neither declaring it gives
 * the current pair, which then fails closed as before.
 */
function filesFor(repoRoot: string, identity: PlanIdentity): PlanFiles {
  const current = currentFiles(repoRoot)
  const previous = previousFiles(repoRoot)
  return !declares(current.binding, identity) && declares(previous.binding, identity) ? previous : current
}

function identityOf(board: BoardState): PlanIdentity {
  return { mission_id: board.mission.mission_id, plan_generation: board.plan_generation ?? 0 }
}

function fail(code: string, message: string, details?: unknown): never {
  throw new CswarmError(code, message, details)
}

/** sha256 of the canonical (validated) packet without its receipt_hash. */
export function packetSha256(packet: TaskPacket): string {
  const verdict = validateTaskPacket(packet)
  const { receipt_hash: _receipt, ...rest } = verdict.ok ? verdict.value : packet
  return sha256Hex(canonicalJson(rest))
}

/** The entry MAC: mission, plan generation, task and what the entry vouches for. */
export function bindingEntryHmac(keyHex: string, identity: PlanIdentity, taskId: string, entry: Omit<BindingEntry, 'hmac'>): string {
  return hmacSha256Hex(
    keyHex,
    canonicalJson({
      mission_id: identity.mission_id,
      plan_generation: identity.plan_generation,
      task_id: taskId,
      packet_sha256: entry.packet_sha256,
      spec_card_sha256: entry.spec_card_sha256,
      receipt_hash: entry.receipt_hash,
    }),
  )
}

function validatePackets(items: readonly unknown[], errors: string[]): TaskPacket[] {
  const packets: TaskPacket[] = []
  const seenTasks = new Set<string>()
  const seenWorkers = new Set<string>()
  items.forEach((item, index) => {
    const verdict = validateTaskPacket(item)
    if (!verdict.ok) {
      errors.push(...verdict.errors.map(error => error.replace(/^\$/, `$.packets[${index}]`)))
      return
    }
    const packet = verdict.value
    if (seenTasks.has(packet.task_id)) errors.push(`$.packets[${index}].task_id: duplicate ${JSON.stringify(packet.task_id)}`)
    if (seenWorkers.has(packet.worker_id)) errors.push(`$.packets[${index}].worker_id: duplicate ${JSON.stringify(packet.worker_id)}`)
    seenTasks.add(packet.task_id)
    seenWorkers.add(packet.worker_id)
    packets.push(packet)
  })
  return packets
}

const PACKETS_FILE_FIELDS: ReadonlySet<string> = new Set(['schema_version', 'base_commit', 'packets'])

/**
 * #206 (as #14 for the board): the packets file and the fields its tolerant read dropped (`$.x`,
 * `$.packets[i].x`; empty when it was stored valid). A field this version does not know, at any
 * depth, is dropped, never a reason to refuse the file; every known field is still validated
 * strictly, and the dropped packet must still match the hash its plan binding signed.
 */
function parsePacketsRead(path: string): { file: TaskPacketsFile; dropped: string[]; droppedByTask: ReadonlyMap<string, string[]> } {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') fail('TASK_PACKETS_MISSING', `${path} does not exist: run plan-waves first`)
    fail('IO_ERROR', `cannot read ${path}: ${messageOf(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    fail('INVALID_TASK_PACKETS', `${path} is not valid JSON: ${messageOf(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) fail('INVALID_TASK_PACKETS', `${path} must hold a JSON object`)
  const file = parsed as Record<string, unknown>
  const dropped = Object.keys(file)
    .filter(key => !PACKETS_FILE_FIELDS.has(key))
    .map(key => `$.${key}`)
  const errors: string[] = []
  if (file.schema_version !== 1) errors.push(`$.schema_version: expected 1, got ${JSON.stringify(file.schema_version)}`)
  if (typeof file.base_commit !== 'string' || !COMMIT.test(file.base_commit)) errors.push('$.base_commit: expected a full git commit id')
  const droppedByIndex: string[][] = []
  const items = Array.isArray(file.packets)
    ? file.packets.map((item: unknown, index) => {
        const read = dropUnknownFields(validateTaskPacket, item)
        droppedByIndex[index] = read.dropped.map(field => field.replace(/^\$/, `$.packets[${index}]`))
        dropped.push(...droppedByIndex[index])
        return read.value
      })
    : undefined
  const packets = items !== undefined ? validatePackets(items, errors) : (errors.push('$.packets: expected array'), [])
  // The fields a read dropped are named too: a reader sees all a hand edit or newer writer changed.
  if (errors.length > 0) fail('INVALID_TASK_PACKETS', `${path} fails validation`, [...errors, ...dropped.map(field => `${field}: unknown field (dropped)`)])
  // No errors: packets[i] is items[i], so each task keeps the fields dropped from its own packet.
  const droppedByTask = new Map(packets.map((packet, index) => [packet.task_id, droppedByIndex[index] ?? []]))
  return { file: { base_commit: file.base_commit as string, packets }, dropped, droppedByTask }
}

const notedDroppedFields = new Set<string>()

/**
 * #206 (as board-store's note for #14): a field the tolerant read dropped is said once per packets
 * file and path on stderr, since the next packet write stores the packets without it.
 */
function noteDroppedFields(path: string, dropped: readonly string[]): void {
  for (const field of dropped) {
    const key = `${path}\u0000${field}`
    if (notedDroppedFields.has(key)) continue
    notedDroppedFields.add(key)
    process.stderr.write(`cswarm packets: ${path} has ${field}, a field this version does not know; it is dropped, and the next packet write stores the packets without it\n`)
  }
}

/**
 * #206: doctor's read of the current packets file: validated as loadVerifiedPackets parses it (no
 * receipt or binding check, nothing written). Undefined when there is none; throws what the
 * loader throws for an unreadable or invalid one.
 */
export function inspectTaskPackets(repoRoot: string): { dropped: string[] } | undefined {
  // The file the loader picks for the board's plan identity (#226: the kept pair after a torn write).
  const board = inspectBoard(repoRoot)?.board
  const path = board === undefined ? taskPacketsPath(repoRoot) : filesFor(repoRoot, identityOf(board)).packets
  if (!existsSync(path)) return undefined
  return { dropped: parsePacketsRead(path).dropped }
}

function readBindingEntries(path: string): Record<string, Partial<BindingEntry>> {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { schema_version?: unknown; tasks?: unknown }
    if (parsed.schema_version !== 2 || typeof parsed.tasks !== 'object' || parsed.tasks === null || Array.isArray(parsed.tasks)) return {}
    return parsed.tasks as Record<string, Partial<BindingEntry>>
  } catch {
    return {}
  }
}

/** The binding check: the entry is signed for this mission and plan generation, and vouches for exactly this packet. */
function checkBinding(entry: Partial<BindingEntry> | undefined, keyHex: string, identity: PlanIdentity, packet: TaskPacket, dropped: readonly string[] = []): void {
  const id = packet.task_id
  // #206: a hash that differs after the read dropped fields is a packet from a newer writer, not a hand edit.
  const newer =
    dropped.length > 0
      ? `; it carries ${dropped.join(', ')}, field(s) this version does not know, so a newer cswarm-mod wrote it: update the plugin or run /swarm-reset`
      : ''
  const signed =
    entry !== undefined &&
    typeof entry.hmac === 'string' &&
    hexDigestsEqual(entry.hmac, bindingEntryHmac(keyHex, identity, id, { packet_sha256: String(entry.packet_sha256), spec_card_sha256: String(entry.spec_card_sha256), receipt_hash: String(entry.receipt_hash) }))
  if (!signed) {
    fail('MANIFEST_RECEIPT_MISMATCH', `task ${id}: no plan binding signed for mission ${identity.mission_id} at plan generation ${identity.plan_generation} (missing, edited, or replayed from another mission or an earlier plan); run /swarm-reset and re-plan`)
  }
  if (entry.spec_card_sha256 !== specCardSha256(packet.spec_card)) fail('RECEIPT_SPEC_CARD_TAMPERED', `task ${id}: spec_card differs from the card the plan accepted${newer || ' (edited, added or removed after planning)'}`)
  if (entry.packet_sha256 !== packetSha256(packet)) fail('MANIFEST_RECEIPT_MISMATCH', `task ${id}: the packet differs from the one the plan accepted${newer || ' (a field was edited after planning)'}`)
  if (entry.receipt_hash !== packet.receipt_hash) fail('MANIFEST_RECEIPT_MISMATCH', `task ${id}: receipt ${packet.receipt_hash} is not the receipt the plan accepted (${String(entry.receipt_hash)})`)
}

/**
 * The receipt the packet names: readable, ADMIT, carrying spec_card_sha256, HMAC-valid, then (when
 * `binding` is given) the binding, then the receipt's card and manifest against the packet. Staleness
 * (policy, staging head, caps) is the caller's: it is what a re-measure fixes.
 */
function verifyReceiptOf(repoRoot: string, keyHex: string, task: TaskPacket, binding?: () => void): BudgetReceipt {
  const id = task.task_id
  const path = join(repoRoot, '.swarm', 'receipts', `${task.receipt_hash}.json`)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return fail(errnoOf(error) === 'ENOENT' ? 'MISSING_RECEIPT' : 'INVALID_RECEIPT', `task ${id}: cannot read receipt ${path}: ${messageOf(error)}`)
  }
  let receipt: Record<string, unknown>
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not a JSON object')
    receipt = parsed as Record<string, unknown>
  } catch (error) {
    return fail('INVALID_RECEIPT', `task ${id}: receipt is not valid JSON: ${messageOf(error)}`)
  }
  if (receipt.verdict !== 'ADMIT') fail('RECEIPT_NOT_ADMITTED', `task ${id}: receipt verdict is ${JSON.stringify(receipt.verdict)}, not "ADMIT"`)
  // A receipt signed before spec_card_sha256 existed cannot vouch for the card; refuse it.
  if (typeof receipt.spec_card_sha256 !== 'string') fail('INVALID_RECEIPT', `task ${id}: receipt ${task.receipt_hash} predates spec_card_sha256 (v0.1.16); run /swarm-reset and re-plan`)
  let expected: string | undefined
  try {
    expected = hmacSha256Hex(
      keyHex,
      receiptSignedPayload({
        git_head: receipt.git_head as string,
        policy_hash: receipt.policy_hash as string,
        manifest: receipt.manifest as BudgetManifestPayload,
        measured_initial: receipt.measured_initial as number,
        verdict: 'ADMIT',
        assumed_upstream_creations: Array.isArray(receipt.assumed_upstream_creations) ? (receipt.assumed_upstream_creations as string[]) : [],
        spec_card_sha256: receipt.spec_card_sha256 as string,
        ...(typeof receipt.edit_slices_sha256 === 'string' ? { edit_slices_sha256: receipt.edit_slices_sha256 } : {}),
      }),
    )
  } catch {
    expected = undefined
  }
  // Constant-time: the recomputed MAC against the hash the packet names, and the file's own claim.
  const signatureOk = expected !== undefined && hexDigestsEqual(expected, task.receipt_hash) && typeof receipt.receipt_hash === 'string' && hexDigestsEqual(receipt.receipt_hash, task.receipt_hash)
  if (!signatureOk) fail('INVALID_RECEIPT_SIGNATURE', `task ${id}: receipt ${task.receipt_hash} fails HMAC-SHA256 verification against .swarm/receipt.key`)
  // v0.1.17: the receipt's signed slice digest is checked before the plan binding, so a widened
  // slice is named as such; the spawn gate loads packets only through here, so it never reaches a worker.
  if (receipt.edit_slices_sha256 !== editSlicesSha256(task.edit_slices)) fail('RECEIPT_EDIT_SLICES_TAMPERED', `task ${id}: edit_slices differ from the windows the signed receipt measured (widened, narrowed, added or removed after measurement)`)
  binding?.()
  if (receipt.spec_card_sha256 !== specCardSha256(task.spec_card)) fail('RECEIPT_SPEC_CARD_TAMPERED', `task ${id}: spec_card differs from the card the signed receipt measured (edited, added or removed after measurement)`)
  const verdict = validateBudgetReceipt(receipt)
  if (!verdict.ok) fail('INVALID_RECEIPT', `task ${id}: receipt is malformed: ${verdict.errors.join('; ')}`, verdict.errors)
  const payload = extractBudgetManifestPayload(task)
  if (!payload.ok) fail('INVALID_TASK_PACKET', `task ${id}: its budget fields are invalid`, payload.errors)
  if (canonicalJson(verdict.value.manifest) !== canonicalJson(payload.value)) {
    fail('MANIFEST_RECEIPT_MISMATCH', `task ${id}: tier/read_only_refs/edit_targets/contract/verify_cmd differ from the measured manifest`)
  }
  return verdict.value
}

/**
 * The only packet reader. Every packet is verified (receipt HMAC, binding for this board's mission
 * and plan generation, card, manifest) and the binding must name no other task; the first failure
 * throws RECEIPT_SPEC_CARD_TAMPERED, MANIFEST_RECEIPT_MISMATCH or a receipt code.
 */
export function loadVerifiedPackets(repoRoot: string, board: BoardState = readBoard(repoRoot)): VerifiedPackets {
  const identity = identityOf(board)
  const files = filesFor(repoRoot, identity)
  const read = parsePacketsRead(files.packets)
  noteDroppedFields(files.packets, read.dropped)
  const file = read.file
  const keyHex = readReceiptKey(repoRoot)
  const entries = readBindingEntries(files.binding)
  const receipts = new Map<string, BudgetReceipt>()
  for (const packet of file.packets) {
    receipts.set(packet.task_id, verifyReceiptOf(repoRoot, keyHex, packet, () => checkBinding(entries[packet.task_id], keyHex, identity, packet, read.droppedByTask.get(packet.task_id))))
  }
  const stale = Object.keys(entries).filter(id => !receipts.has(id))
  if (stale.length > 0) fail('MANIFEST_RECEIPT_MISMATCH', `task ${stale.join(', ')}: bound by the plan but missing from the packet file (a packet was removed after planning)`)
  return { ...file, receipts }
}

/**
 * The only packet writer (callers hold the board lock and write `board` right after). Refuses a
 * packet its own receipt does not vouch for, bumps `board.plan_generation`, writes the packets and
 * a binding that names exactly them, signed for the board's mission and new generation; returns the packet path.
 */
export function writeBoundPackets(repoRoot: string, file: TaskPacketsFile, board: BoardState): string {
  const errors: string[] = []
  const packets = validatePackets(file.packets, errors)
  if (!COMMIT.test(file.base_commit)) errors.push('$.base_commit: expected a full git commit id')
  if (errors.length > 0) fail('INVALID_TASK_PACKETS', 'refusing to write invalid task packets', errors)
  const keyHex = readReceiptKey(repoRoot)
  for (const packet of packets) verifyReceiptOf(repoRoot, keyHex, packet)
  // The pair the board still points at, kept until the board write lands (#226).
  const kept = filesFor(repoRoot, identityOf(board))
  const current = currentFiles(repoRoot)
  board.plan_generation = (board.plan_generation ?? 0) + 1
  const identity = identityOf(board)
  const tasks: Record<string, BindingEntry> = {}
  for (const packet of packets) {
    const entry = { packet_sha256: packetSha256(packet), spec_card_sha256: specCardSha256(packet.spec_card), receipt_hash: packet.receipt_hash }
    tasks[packet.task_id] = { ...entry, hmac: bindingEntryHmac(keyHex, identity, packet.task_id, entry) }
  }
  try {
    // Keep the board's pair as `.prev` (packets first: a kill between leaves the current pair whole
    // and declaring the board), unless it already is `.prev` (a second kill before the board write).
    if (kept.binding === current.binding && existsSync(current.packets) && existsSync(current.binding)) {
      const previous = previousFiles(repoRoot)
      writeFileAtomic(previous.packets, readFileSync(current.packets, 'utf8'))
      writeFileAtomic(previous.binding, readFileSync(current.binding, 'utf8'))
    }
    // The binding before the packets: once it declares N+1, the reader takes `.prev` until the board says N+1.
    writeFileAtomic(current.binding, `${canonicalJson({ schema_version: 2, ...identity, tasks })}\n`)
    writeFileAtomic(current.packets, `${JSON.stringify({ schema_version: 1, base_commit: file.base_commit, packets: file.packets }, null, 2)}\n`)
  } catch (error) {
    fail('IO_ERROR', `cannot write the task packets: ${messageOf(error)}`)
  }
  return taskPacketsPath(repoRoot)
}
