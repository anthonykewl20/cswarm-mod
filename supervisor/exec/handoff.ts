// v0.2 E11.2 (#35) · the in-task handoff (design §3.11, audit F15; the Amp handoff pattern). A Sonnet
// worker whose session reaches its context soft cap answers the wrap-up with its packet; its notes say
// what is left. If that pass did not get through the gates, the supervisor writes a handoff note:
// - done: the files the worktree changed (git, not the worker's claim);
// - remaining: the worker's own notes (or its last words when it wrote no packet);
// - failing: the gate stop it ended on.
// A fresh session continues in the same worktree with that note at the end of its turn-1 message
// (`buildHandoffPrompt`), at most HANDOFF_MAX_PASSES times per task. The note is capped at
// HANDOFF_NOTE_MAX_BYTES and its size is written to the handoff receipt (`<run>-note.json`).
//
// Pure: no clock, no file, no git. The engine gathers the facts and runs the sessions.

/** A task that outgrows one context finishes through at most this many handoffs. */
export const HANDOFF_MAX_PASSES = 2

/** The `<HANDOFF>` block's byte cap: the facts are cut to fit, never the instruction. */
export const HANDOFF_NOTE_MAX_BYTES = 2_048

/** The worker's own words in the note (its packet notes or last text), at most this many code points. */
export const HANDOFF_REMAINING_MAX_CHARS = 600

/** The verify command quoted in the instruction, at most this many bytes (so the instruction always fits). */
export const HANDOFF_VERIFY_CMD_MAX_BYTES = 400

/** What the retiring session leaves for the next one. */
export type HandoffFacts = {
  task_id: string
  /** The session that reached its soft cap. */
  from_run_id: string
  /** 1-based: which handoff this is. */
  pass: number
  verify_cmd: string
  /** Paths the worktree changed so far. */
  done: readonly string[]
  /** What the retiring worker says is left ('' when it said nothing). */
  remaining: string
  /** The gate stops the retiring session ended on (code first). */
  failing: readonly string[]
}

export type HandoffNote = {
  /** The `<HANDOFF>` block, newline-terminated, at most `cap_bytes` UTF-8 bytes. */
  text: string
  bytes: number
  cap_bytes: number
  /** A fact was cut or left out to fit the cap. */
  truncated: boolean
}

/** The handoff receipt the engine writes next to the session's result. */
export type HandoffReceipt = {
  kind: 'HANDOFF'
  task_id: string
  run_id: string
  from_run_id: string
  pass: number
  max_passes: number
  note_bytes: number
  note_cap_bytes: number
  truncated: boolean
  note: string
}

/** The fresh session's run id: `<first run>-handoff<pass>`. */
export function handoffRunId(firstRunId: string, pass: number): string {
  return `${firstRunId}-handoff${pass}`
}

export type HandoffCandidate = {
  /** The session's transport outcome: only a soft-capped session hands off. */
  outcome: string
  /** The gate verdict's stop kind (undefined: the session did not stop). */
  stopKind: string | undefined
  planFault: boolean
  role: string
  tier: string
  aborted: boolean
  /** Handoffs this task has already used. */
  used: number
}

/**
 * A worker session hands off when it ended at its context soft cap and its gate verdict is a FAILED
 * stop a fresh context can work on: a Sonnet worker (not a fixer), no stop only the plan can fix, the
 * run not aborted, and fewer than HANDOFF_MAX_PASSES handoffs used.
 */
export function shouldHandOff(candidate: HandoffCandidate): boolean {
  return (
    candidate.outcome === 'SOFT_CAPPED' &&
    candidate.stopKind === 'FAILED' &&
    !candidate.planFault &&
    candidate.role === 'worker' &&
    candidate.tier === 'sonnet' &&
    !candidate.aborted &&
    candidate.used < HANDOFF_MAX_PASSES
  )
}

/** One line: a forged HANDOFF tag and control characters are neutralized. */
function clean(text: string): string {
  return text
    .replace(/<\/?\s*HANDOFF/gi, '[handoff')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8')

/** The longest prefix of `text` (whole code points) of at most `max` bytes, with an ellipsis when cut. */
function clipBytes(text: string, max: number): string {
  if (byteLength(text) <= max) return text
  const room = max - byteLength('…')
  if (room <= 0) return ''
  let out = ''
  for (const ch of text) {
    if (byteLength(out + ch) > room) break
    out += ch
  }
  return `${out}…`
}

/**
 * The `<HANDOFF>` block: the instruction always, then `done`, `remaining` and each `failing` line in
 * that order while they fit HANDOFF_NOTE_MAX_BYTES; the first line that does not fit is clipped to
 * the room left and the rest are dropped (`truncated`).
 */
export function renderHandoffNote(facts: HandoffFacts, cap = HANDOFF_NOTE_MAX_BYTES): HandoffNote {
  const head = [
    '<HANDOFF>',
    `You continue task ${clean(facts.task_id)} from session ${clean(facts.from_run_id)}, which reached its context soft cap (handoff ${facts.pass} of ${HANDOFF_MAX_PASSES}). Its edits are in this worktree: do not redo them. Read what you need, finish what remains, make the failing checks pass (do not weaken, skip or focus tests), call run_verify on the final bytes (\`${clipBytes(clean(facts.verify_cmd), HANDOFF_VERIFY_CMD_MAX_BYTES)}\`) and report DONE.`,
  ].join('\n')
  const tail = '</HANDOFF>\n'
  // Whole code points: a cut never splits a surrogate pair.
  const remaining = [...clean(facts.remaining)]
  const lines = [
    `done: ${facts.done.length === 0 ? 'no file changed yet' : facts.done.map(clean).join(', ')}`,
    `remaining: ${remaining.length === 0 ? 'not stated' : remaining.length > HANDOFF_REMAINING_MAX_CHARS ? `${remaining.slice(0, HANDOFF_REMAINING_MAX_CHARS - 1).join('')}…` : remaining.join('')}`,
    ...facts.failing.map(line => `failing: ${clean(line)}`),
  ]
  let truncated = remaining.length > HANDOFF_REMAINING_MAX_CHARS
  let body = ''
  for (const line of lines) {
    const room = cap - byteLength(`${head}\n${body}${tail}`) - 1
    if (byteLength(line) <= room) {
      body += `${line}\n`
      continue
    }
    truncated = true
    const clipped = clipBytes(line, room)
    if (clipped !== '') body += `${clipped}\n`
    break
  }
  const text = `${head}\n${body}${tail}`
  return { text, bytes: byteLength(text), cap_bytes: cap, truncated }
}

/** The receipt of one handoff: who handed to whom, and the note with its measured size against the cap. */
export function handoffReceipt(facts: HandoffFacts, runId: string, note: HandoffNote): HandoffReceipt {
  return {
    kind: 'HANDOFF',
    task_id: facts.task_id,
    run_id: runId,
    from_run_id: facts.from_run_id,
    pass: facts.pass,
    max_passes: HANDOFF_MAX_PASSES,
    note_bytes: note.bytes,
    note_cap_bytes: note.cap_bytes,
    truncated: note.truncated,
    note: note.text,
  }
}
