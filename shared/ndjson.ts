// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.

import { thrownText } from './safe-json'

export const DEFAULT_MAX_LINE_LENGTH = 262_144

/** One item the buffer yields. `lineNumber` is 1-based and counts every physical line, blank ones too. */
export type NdjsonItem =
  | { kind: 'line'; lineNumber: number; line: string }
  | {
      kind: 'overflow'
      lineNumber: number
      /** Characters the corrupt line held (newline and a trailing `\r` excluded); none were kept. */
      length: number
      maxLineLength: number
      /** False when the stream ended before the corrupt line's newline (reported by `flush`). */
      isTerminated: boolean
    }
  | {
      kind: 'truncated'
      lineNumber: number
      /** Trailing data after the last newline at EOF (`\r` stripped). Not parsed as a complete record. */
      partial: string
    }

export type NdjsonBufferOptions = { maxLineLength?: number }

/**
 * Splits a text stream that arrives in arbitrary chunks (as `$.process.spawn` delivers it:
 * "text as it came, not lines") into complete lines.
 *
 * - Splits on `\n`, strips one trailing `\r` (so `\r\n` works across chunk boundaries).
 * - Skips lines that are empty or whitespace only.
 * - A line longer than `maxLineLength` is never held whole: the buffer keeps at most
 *   `maxLineLength + 1` characters, then discards to the next `\n` and yields one `overflow`.
 * - `flush()` at EOF reports data with no final newline as `truncated` (or an unterminated
 *   overflow), and resets the buffer.
 */
export class NdjsonLineBuffer {
  readonly maxLineLength: number
  private pending = ''
  private discarding = false
  private discardedLength = 0
  private discardEndsWithCr = false
  private lineNumber = 0

  constructor(options: NdjsonBufferOptions = {}) {
    const max = options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH
    if (!Number.isInteger(max) || max < 1) {
      throw new RangeError(`maxLineLength must be a positive integer, got ${String(max)}`)
    }
    this.maxLineLength = max
  }

  /** Characters currently held for the unfinished line (bounded by maxLineLength + 1). */
  get pendingLength(): number {
    return this.pending.length
  }

  push(chunk: string): NdjsonItem[] {
    const items: NdjsonItem[] = []
    let from = 0
    while (from < chunk.length) {
      const newline = chunk.indexOf('\n', from)
      const end = newline === -1 ? chunk.length : newline
      this.append(chunk.slice(from, end))
      if (newline === -1) {
        break
      }
      this.endLine(items)
      from = newline + 1
    }
    return items
  }

  flush(): NdjsonItem[] {
    const items: NdjsonItem[] = []
    if (this.discarding) {
      this.lineNumber++
      items.push({
        kind: 'overflow',
        lineNumber: this.lineNumber,
        length: this.discardedLength - (this.discardEndsWithCr ? 1 : 0),
        maxLineLength: this.maxLineLength,
        isTerminated: false,
      })
    } else {
      const partial = stripCr(this.pending)
      if (partial.trim() !== '') {
        this.lineNumber++
        items.push({ kind: 'truncated', lineNumber: this.lineNumber, partial })
      }
    }
    this.pending = ''
    this.discarding = false
    this.discardedLength = 0
    this.discardEndsWithCr = false
    return items
  }

  private append(text: string): void {
    if (text === '') {
      return
    }
    if (this.discarding) {
      this.discardedLength += text.length
      this.discardEndsWithCr = text.endsWith('\r')
      return
    }
    // Room for maxLineLength characters plus one trailing \r of a \r\n ending.
    if (this.pending.length + text.length > this.maxLineLength + 1) {
      this.discarding = true
      this.discardedLength = this.pending.length + text.length
      this.discardEndsWithCr = text.endsWith('\r')
      this.pending = ''
      return
    }
    this.pending += text
  }

  private endLine(items: NdjsonItem[]): void {
    this.lineNumber++
    if (this.discarding) {
      items.push({
        kind: 'overflow',
        lineNumber: this.lineNumber,
        length: this.discardedLength - (this.discardEndsWithCr ? 1 : 0),
        maxLineLength: this.maxLineLength,
        isTerminated: true,
      })
      this.discarding = false
      this.discardedLength = 0
      this.discardEndsWithCr = false
      return
    }
    const line = stripCr(this.pending)
    this.pending = ''
    if (line.length > this.maxLineLength) {
      items.push({
        kind: 'overflow',
        lineNumber: this.lineNumber,
        length: line.length,
        maxLineLength: this.maxLineLength,
        isTerminated: true,
      })
      return
    }
    if (line.trim() !== '') {
      items.push({ kind: 'line', lineNumber: this.lineNumber, line })
    }
  }
}

function stripCr(text: string): string {
  return text.endsWith('\r') ? text.slice(0, -1) : text
}

export type NdjsonParse = { ok: true; value: unknown } | { ok: false; error: string }

/** Parses one complete line as JSON; never throws. */
export function parseNdjsonLine(line: string): NdjsonParse {
  try {
    return { ok: true, value: JSON.parse(line) as unknown }
  } catch (error) {
    return { ok: false, error: thrownText(error) }
  }
}
