// #103 (audit F36): the Mod's debug log, as the Mod and the supervisor CLI share it. The Mod's sandbox
// has no fs, so every error it swallows is sent, batched, to `supervisor-cli mod-log`, which keeps
// the counters and a bounded tail of lines in `.swarm/mod-debug.json`; `/swarm-doctor` shows them.
// Pure: no Node, no npm.

/** What a swallowed error was. Each kind is one counter; `mod_error` is every other swallowed error. */
export const MOD_DEBUG_KINDS = ['dropped_event', 'failed_wakeup', 'reattach_error', 'mod_error'] as const
export type ModDebugKind = (typeof MOD_DEBUG_KINDS)[number]
export type ModDebugCounters = Record<ModDebugKind, number>

/** The most characters one debug-log line keeps (line breaks are flattened first). */
export const MOD_DEBUG_TEXT_MAX = 500
/**
 * The most lines one `mod-log` call carries. A burst past it is still counted in full (`counts`);
 * only its extra lines are left out, so a flood of drops never becomes a flood of argv.
 */
export const MOD_DEBUG_BATCH_LINES_MAX = 20

/** One `mod-log` call: how many errors of each kind, and (at most MOD_DEBUG_BATCH_LINES_MAX of) their lines. */
export type ModDebugBatch = { counts: Partial<ModDebugCounters>; lines: { kind: ModDebugKind; text: string }[] }

export function isModDebugKind(value: unknown): value is ModDebugKind {
  return typeof value === 'string' && (MOD_DEBUG_KINDS as readonly string[]).includes(value)
}

/** One log line as it is kept: one line, at most MOD_DEBUG_TEXT_MAX characters. */
export function flatDebugText(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').slice(0, MOD_DEBUG_TEXT_MAX)
}

export function zeroModDebugCounters(): ModDebugCounters {
  return { dropped_event: 0, failed_wakeup: 0, reattach_error: 0, mod_error: 0 }
}
