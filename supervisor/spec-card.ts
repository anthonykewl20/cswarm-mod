// v0.1.16 Michelin: the task's SpecCard as the worker sees it. renderSpecCardBlock is the one
// renderer: prompts.ts injects it into the worker's dynamic turn-1 message (after the MODE line,
// before the files) and measure-task counts the very same bytes as the task's `spec_card` piece.
// The static Sonnet system prompt and shared prefix never change: a task with no card gets nothing.
import type { SpecCard, TaskPacket } from '../shared/schemas'
import type { Effort } from './spawn-gate'

export const ONE_WAY_DOOR_CALLOUT = '[ONE-WAY DOOR]'

/** True when the task's card marks it one-way (hard to reverse once merged). */
export function isOneWayDoor(task: Pick<TaskPacket, 'spec_card'>): boolean {
  return task.spec_card?.door_type === 'one_way'
}

/**
 * The SDK effort a Sonnet coder runs at: a two-way card runs at medium; a one-way card, a gate
 * repair pass and a legacy task with no card stay at high.
 */
export function workerEffortOf(task: Pick<TaskPacket, 'spec_card'>, gatefix: boolean): Effort {
  if (gatefix || task.spec_card === undefined) return 'high'
  return task.spec_card.door_type === 'two_way' ? 'medium' : 'high'
}

/** Card text cannot open or close the block it sits in; everything else stays byte for byte. */
function safe(text: string): string {
  return text.replace(/<(\/?)\s*SPEC_CARD/gi, '[$1SPEC_CARD')
}

/**
 * The deterministic `<SPEC_CARD>` block of a validated card: its fields, then the worker protocol
 * (spec-matrix rows as tests first, no stubs or paraphrased literals, run_verify last) and the two
 * receipt fields the worker adds. A one-way card opens with the `[ONE-WAY DOOR]` line.
 */
export function renderSpecCardBlock(card: SpecCard): string {
  const lines = [`<SPEC_CARD playbook="${card.playbook}" door="${card.door_type}">`]
  if (card.door_type === 'one_way') lines.push(`${ONE_WAY_DOOR_CALLOUT} hard to reverse once merged: change only what the card names.`)
  lines.push(`WHY: ${safe(card.why)}`)
  if (card.data_shape !== undefined) lines.push(`DATA_SHAPE: ${safe(card.data_shape)}`)
  if (card.verbatim_literals.length > 0) lines.push('LITERALS (byte for byte):', ...card.verbatim_literals.map(item => `- ${safe(item)}`))
  if (card.boundary_matrix.length > 0) lines.push('BOUNDARY_MATRIX (case: input => expected):', ...card.boundary_matrix.map(row => `- ${safe(row.case)}${row.kind === undefined ? '' : ` [${row.kind}]`}: ${safe(row.input)} => ${safe(row.expected)}`))
  if (card.error_partition.length > 0) lines.push('ERROR_PARTITION:', ...card.error_partition.map(item => `- ${safe(item)}`))
  if (card.seam_contract !== undefined) lines.push(`SEAM: ${card.seam_contract.upstream_files.join(', ')}; invariant: ${safe(card.seam_contract.invariant)}`)
  lines.push(
    'Order: write each BOUNDARY_MATRIX row and ERROR_PARTITION class as a test first, then the code.',
    'Done means: no stub, TODO or skipped row; every literal copied exactly; run_verify after your last edit.',
    'Receipt: add "assumptions":[...] and "friction_signals":[...] to your JSON, each at most 6 one-line items of 140 chars.',
    '</SPEC_CARD>',
  )
  return `${lines.join('\n')}\n`
}
