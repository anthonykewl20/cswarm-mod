/**
 * How cswarm-mod's tool calls read in the transcript (v0.1.17).
 *
 * The host draws an MCP-style call as `<server> - <tool> (MCP)(key: value, ...)` and wraps every
 * argument under the opening parenthesis, so a full propose_mission plan became a tall column
 * indented past the long tool name. Each tool now registers a short `title`, and a `ToolUse`
 * render hook draws a finished, collapsed terminal row as a native one:
 * `● Propose mission(id · 4 files · 5 checks · 1 verify cmd)`. Elsewhere (running, interrupted,
 * other surfaces) the host's row gets the one-line input instead. The full input stays in ctrl+o
 * and in the call itself.
 */

/** What the transcript calls each tool, as a native row would (`Bash(...)`, `Read(...)`). */
export const TOOL_TITLES = {
  scout_repo: 'Scout',
  gh_read: 'GitHub',
  propose_mission: 'Propose mission',
  dispatch_swarm: 'Dispatch swarm',
  open_swarm_panel: 'Swarm panel',
} as const

export type CswarmToolName = keyof typeof TOOL_TITLES

const PREFIX = 'mcp__cswarm-mod__'

/** The cswarm tool a row draws, or null for any other tool. */
export function cswarmToolOf(tool: string): CswarmToolName | null {
  if (!tool.startsWith(PREFIX)) return null
  const name = tool.slice(PREFIX.length)
  return Object.hasOwn(TOOL_TITLES, name) ? (name as CswarmToolName) : null
}

const countOf = (value: unknown, one: string): string | null => {
  if (!Array.isArray(value) || value.length === 0) return null
  return `${value.length} ${one}${value.length === 1 ? '' : 's'}`
}

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`
}

/** One collapsed row's argument: the field it stands for and its one-line text. */
export type ToolRowSummary = { key: string; text: string }

/**
 * The one-line argument a collapsed row shows, or null to leave the row as the host draws it
 * (an input of the wrong shape, or a tool whose input is already one short line).
 */
export function toolRowSummary(tool: CswarmToolName, input: unknown): ToolRowSummary | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const fields = input as Record<string, unknown>
  switch (tool) {
    case 'propose_mission': {
      if (typeof fields.id !== 'string') return null
      const parts = [
        fields.id,
        countOf(fields.files, 'file'),
        countOf(fields.checks, 'check'),
        countOf(fields.verify, 'verify cmd'),
        countOf(fields.tickets, 'ticket'),
      ].filter((part): part is string => part !== null)
      return { key: 'plan', text: parts.join(' · ') }
    }
    case 'dispatch_swarm':
      return typeof fields.mission_hash === 'string' ? { key: 'mission', text: fields.mission_hash.slice(0, 12) } : null
    case 'scout_repo':
      return typeof fields.question === 'string' ? { key: 'question', text: oneLine(fields.question, 100) } : null
    default:
      return null
  }
}
