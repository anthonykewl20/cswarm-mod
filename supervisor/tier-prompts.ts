// The deterministic turn-1 framing a worker receives, per tier. measure-task measures exactly this
// (system + tools + the task framing and files built here); supervisor/prompts.ts sends the same bytes.
import type { BudgetManifestPayload, WorkerTier } from '../shared/schemas'

/** Prefix of every in-process tool the workers, orchestrator and reviewer see (`mcp__<server>__<tool>`). */
export const CSWARM_TOOL_PREFIX = 'mcp__cswarm-tools__'

const RESULT_PACKET_SHAPE =
  '{"status":"DONE|NEED_CONTEXT|FAILED","files_changed":["<repo path>"],"verify":{"cmd":"<verify_cmd or empty>","exit_code":<int or null>,"passed":<bool>,"summary":"<short>"},"notes":"<at most 150 tokens>","missing_files":["<repo path or path:start-end>"]}'

/**
 * The static system prompt of each worker tier: byte-identical for every task, with no ids,
 * timestamps or file contents, so sibling workers share one prompt-cache prefix. measure-task
 * counts exactly these bytes (with TIER_TOOLS) as the base of a worker's turn-1 context.
 */
export const TIER_SYSTEM_PROMPTS: Readonly<Record<WorkerTier, string>> = {
  haiku: [
    'You are a cswarm read-only worker (tier haiku). You answer ONE task from the files injected in the user message.',
    'Rules:',
    `1. Never edit anything. Your only tools are ${CSWARM_TOOL_PREFIX}read_slice, ${CSWARM_TOOL_PREFIX}grep_repo and ${CSWARM_TOOL_PREFIX}list_files.`,
    '2. The injected files are free. Any other read spends a small fixed budget; overrunning it ends your run with NEED_CONTEXT.',
    '3. If the answer needs files you were not given, stop at once: status NEED_CONTEXT with missing_files. Never guess.',
    '4. Tool output per turn is capped; longer output is cut to a head and tail with a pointer to a log.',
    '5. If a tool answers SOFT_CAP_REACHED, stop using tools and output your final JSON packet immediately.',
    'Output: exactly one JSON object, no prose, no Markdown, no code fence, at most 600 characters:',
    RESULT_PACKET_SHAPE,
    'For a read-only task: files_changed is [], verify.cmd is "" and verify.exit_code is null; put the answer in notes.',
  ].join('\n'),
  sonnet: [
    'You are a cswarm coder (tier sonnet). You complete ONE task inside your own isolated git worktree.',
    'Rules:',
    '1. Edit only files injected with mode="edit" or mode="create": the task\'s edit targets. Files with mode="read" are context; never edit them.',
    `2. Prefer ${CSWARM_TOOL_PREFIX}surgical_edit (exact old_text -> new_text) over ${CSWARM_TOOL_PREFIX}write_target; use write_target only to create a file or rewrite a small one.`,
    `3. Before status DONE, call ${CSWARM_TOOL_PREFIX}run_verify and fix every failure until it exits 0. Never claim DONE on a failing verify.`,
    '4. The injected files are free. Any other read spends a small fixed budget; overrunning it ends your run with NEED_CONTEXT.',
    '5. If you need code you were not given, answer status NEED_CONTEXT with missing_files right away. Never guess at unseen code.',
    '6. Tool output per turn is capped; longer output is cut to a head and tail with a pointer to a log.',
    '7. If a tool answers SOFT_CAP_REACHED, stop using tools and output your final JSON packet immediately.',
    'Output: exactly one JSON object, no prose, no Markdown, no code fence, at most 600 characters:',
    RESULT_PACKET_SHAPE,
  ].join('\n'),
}

type ToolSchema = { name: string; description: string; input_schema: Record<string, unknown> }

const pathProp = { type: 'string', description: 'Repository-relative path.' }

const READ_SLICE: ToolSchema = {
  name: `${CSWARM_TOOL_PREFIX}read_slice`,
  description: 'Read a repository file, optionally lines start_line..end_line (1-indexed, inclusive).',
  input_schema: {
    type: 'object',
    properties: { path: pathProp, start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 } },
    required: ['path'],
    additionalProperties: false,
  },
}
const GREP_REPO: ToolSchema = {
  name: `${CSWARM_TOOL_PREFIX}grep_repo`,
  description: 'Search tracked and new repository files for a regular expression; at most 50 matching lines.',
  input_schema: {
    type: 'object',
    properties: { pattern: { type: 'string' }, path_prefix: pathProp },
    required: ['pattern'],
    additionalProperties: false,
  },
}
const LIST_FILES: ToolSchema = {
  name: `${CSWARM_TOOL_PREFIX}list_files`,
  description: 'List repository files, optionally under a path prefix; at most 200 paths.',
  input_schema: { type: 'object', properties: { path_prefix: pathProp }, additionalProperties: false },
}
const SURGICAL_EDIT: ToolSchema = {
  name: `${CSWARM_TOOL_PREFIX}surgical_edit`,
  description: 'Replace one exact, unique occurrence of old_text with new_text in an edit target (every occurrence with replace_all).',
  input_schema: {
    type: 'object',
    properties: { path: pathProp, old_text: { type: 'string' }, new_text: { type: 'string' }, replace_all: { type: 'boolean' } },
    required: ['path', 'old_text', 'new_text'],
    additionalProperties: false,
  },
}
const WRITE_TARGET: ToolSchema = {
  name: `${CSWARM_TOOL_PREFIX}write_target`,
  description: 'Create or overwrite an edit target with the given content.',
  input_schema: {
    type: 'object',
    properties: { path: pathProp, content: { type: 'string' } },
    required: ['path', 'content'],
    additionalProperties: false,
  },
}
const RUN_VERIFY: ToolSchema = {
  name: `${CSWARM_TOOL_PREFIX}run_verify`,
  description: "Run the task's verify command in the worktree; returns the exit code and a bounded excerpt of the output.",
  input_schema: { type: 'object', properties: {}, additionalProperties: false },
}

export const TIER_TOOLS: Readonly<Record<WorkerTier, readonly ToolSchema[]>> = {
  haiku: [READ_SLICE, GREP_REPO, LIST_FILES],
  sonnet: [READ_SLICE, GREP_REPO, LIST_FILES, SURGICAL_EDIT, WRITE_TARGET, RUN_VERIFY],
}

export type FileMode = 'edit' | 'create' | 'read'

/** `<file path="src/a.ts" mode="read" lines="3-9">\n` */
export function fileHeader(path: string, mode: FileMode, lines?: { start: number; end: number }): string {
  const range = lines === undefined ? '' : ` lines="${lines.start}-${lines.end}"`
  return `<file path="${path}" mode="${mode}"${range}>\n`
}

/** Content always ends with a newline before the closing tag. */
export function fileFooter(content: string): string {
  return `${content === '' || content.endsWith('\n') ? '' : '\n'}</file>\n`
}

/** The framing around the files: task wrapper, contract and verify command. */
export function taskFraming(manifest: BudgetManifestPayload): { open: string; close: string } {
  const open = [
    `<cswarm-task tier="${manifest.tier}">`,
    '<contract>',
    manifest.contract,
    '</contract>',
    `<verify_cmd>${manifest.verify_cmd}</verify_cmd>`,
    '',
  ].join('\n')
  return { open, close: '</cswarm-task>\n' }
}

/** The mission body (goal, constraints, non-goals, scope) in a worker's header, at most. */
export const MISSION_CONTEXT_MAX_CHARS = 1_500
/** The `OUTCOMES: OC-1, PR-2, ...` line of a worker's message, at most (cut deterministically). */
export const OUTCOMES_LINE_MAX_CHARS = 240
const MISSION_ID_MAX_CHARS = 64
const TASK_ID_MAX_CHARS = 64
const TASK_TITLE_MAX = 90

/**
 * The most characters the per-task lines ahead of the task framing can take in a worker's turn-1
 * message: `<cswarm-mission id>` + its <= 1,500-char body, the `TASK <id>: <title>` line and the
 * bounded OUTCOMES line. measure-task cannot see the mission, so exact mode adds this worst case
 * to the framing piece at one token per character (pessimistic for ASCII and CJK alike); in
 * fallback mode it is covered by `basePromptFallbackTokens` (a spec checks it fits per tier).
 */
export const WORKER_HEADER_MAX_CHARS =
  '<cswarm-mission id="">\n'.length +
  MISSION_ID_MAX_CHARS +
  MISSION_CONTEXT_MAX_CHARS +
  '\n</cswarm-mission>\n'.length +
  'TASK : \n'.length +
  TASK_ID_MAX_CHARS +
  TASK_TITLE_MAX +
  OUTCOMES_LINE_MAX_CHARS +
  1

/** A stand-in the size of an upstream creation's reserve, so its bytes are framed like any file. */
export function reservePlaceholder(bytes: number): string {
  return 'x'.repeat(bytes)
}
