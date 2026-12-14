// v0.1.16 Michelin: the $0 post-wave seam check.
//
// After wave N merges, every wave N+1 task with a spec_card.seam_contract is checked against the
// merged staging tree: each `name(params)` its invariant names must still be exported by one of its
// upstream_files with the same arity (and the same parameter names when the invariant spells plain
// identifiers). A merged wave-N worker friction signal that says CONTRACT_MISMATCH, or names an
// upstream file, is drift too. Clean means zero orchestrator turns; drift feeds a bounded re-plan.

import type { ResultPacket, SpecCard, TaskPacket } from '../shared/schemas'
import { stripComments } from './import-scan'
import type { EditSlice, EditSlices } from '../shared/edit-slices'
import { buildSymbolMap } from '../shared/symbol-index'
import type { SymbolSpan } from '../shared/symbol-index'
import { reanchorRange } from './slice-drift'
import type { Hunk } from './slice-drift'

export type SeamDrift = {
  task_id: string
  file: string
  reason: string
  /** 'worker': built from a merged worker's friction signal, an unverified claim (absent: code-verified). */
  source?: 'worker'
}
export type SeamCheckResult = { clean: boolean; drift: SeamDrift[] }
export type SeamCheckInput = {
  /** Reads a repo-relative path from the merged staging tree; undefined when it does not exist. */
  readFile: (path: string) => string | undefined
  mergedResults: readonly Pick<ResultPacket, 'task_id' | 'files_changed' | 'friction_signals'>[]
  nextWaveTasks: readonly (Pick<TaskPacket, 'task_id'> & { spec_card?: SpecCard })[]
}

/** One exported callable: its parameter names, or undefined when they are unknown (a class). */
export type ExportSignature = { name: string; params: string[] | undefined }

export const SEAM_DRIFT_MAX = 12
/** A worker friction signal quoted in a drift reason: angle brackets dropped, at most this many chars. */
export const SEAM_REPORT_MAX_CHARS = 140
/** The engine reads at most this much of each upstream file from the staging tree. */
export const SEAM_SOURCE_MAX_BYTES = 256 * 1024
/** Declarations are matched one line at a time; a longer (minified) line is skipped. */
export const SEAM_LINE_MAX_CHARS = 2_000
const IDENT = '[A-Za-z_$][\\w$]*'
const GENERICS = '(?:<[^>()]*>)?'
const CONTRACT_MISMATCH = /\bCONTRACT_MISMATCH\b/

/** The index of the bracket closing the one at `open`, skipping strings; -1 when unbalanced. */
function closingIndex(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      for (i++; i < text.length && text[i] !== quote; i++) if (text[i] === '\\') i++
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** Splits a parameter list at its top-level commas (`=>` does not close a generic). */
function splitParams(list: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < list.length; i++) {
    const ch = list[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      for (i++; i < list.length && list[i] !== quote; i++) if (list[i] === '\\') i++
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++
    else if (ch === ')' || ch === ']' || ch === '}' || (ch === '>' && list[i - 1] !== '=')) depth--
    else if (ch === ',' && depth === 0) {
      out.push(list.slice(start, i))
      start = i + 1
    }
  }
  out.push(list.slice(start))
  return out.map(part => part.trim()).filter(part => part !== '')
}

/** A parameter's name: `...rest`, `x?: T`, `x = 1`, `public x: T` -> the identifier; destructuring -> `{}`/`[]`. */
function paramName(param: string): string {
  const text = param.replace(/^(?:@\w+(?:\([^)]*\))?\s+)*/, '').replace(/^(?:(?:public|private|protected|readonly|override)\s+)+/, '').replace(/^\.\.\./, '')
  if (text.startsWith('{')) return '{}'
  if (text.startsWith('[')) return '[]'
  return new RegExp(`^${IDENT}`).exec(text)?.[0] ?? text
}

function paramsAt(text: string, open: number): string[] | undefined {
  const close = closingIndex(text, open)
  return close < 0 ? undefined : splitParams(text.slice(open + 1, close)).map(paramName)
}

/**
 * Exported callables of a JS/TS source: `export [default] [async] function name(...)`,
 * `export const name = [async] (...) =>` / `= function (...)` / `= x =>`, `export class Name`,
 * `export default function (...)` (name `default`), `export { a, b as c }` of local declarations,
 * and CommonJS `module.exports.name = ...` / `exports.name = ...`.
 */
export function exportSignatures(source: string): ExportSignature[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' ')).replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
  const local = new Map<string, string[] | undefined>()
  const out = new Map<string, string[] | undefined>()
  const callable = (prefix: string): RegExp =>
    new RegExp(
      `${prefix}(?:async\\s+)?function\\*?\\s*(${IDENT})\\s*${GENERICS}\\s*\\(|${prefix}(?:const|let|var)\\s+(${IDENT})\\s*(?::[^=]+)?=\\s*(?:async\\s+)?(?:function\\*?\\s*(?:${IDENT})?\\s*${GENERICS}\\s*\\(|${GENERICS}\\s*\\(|(${IDENT})\\s*=>)|${prefix}(?:abstract\\s+)?class\\s+(${IDENT})`,
      'g',
    )
  // One line at a time (at most SEAM_LINE_MAX_CHARS), so a type annotation scan never runs past its line.
  const collect = (pattern: RegExp, into: Map<string, string[] | undefined>): void => {
    let offset = 0
    for (const line of text.split('\n')) {
      const lineStart = offset
      offset += line.length + 1
      if (line.length > SEAM_LINE_MAX_CHARS) continue
      for (const match of line.matchAll(pattern)) {
        const name = match[1] ?? match[2] ?? match[4]
        if (name === undefined) continue
        const end = lineStart + (match.index ?? 0) + match[0].length
        const params = match[4] !== undefined ? undefined : match[3] !== undefined ? [match[3]] : paramsAt(text, end - 1)
        if (!into.has(name)) into.set(name, params)
      }
    }
  }
  collect(callable('(?:^|[\\s;}])(?:export\\s+)?(?:default\\s+)?'), local)
  collect(callable('\\bexport\\s+(?:default\\s+)?'), out)
  for (const match of text.matchAll(/\bexport\s+default\s+(?:async\s+)?function\s*\*?\s*(?:<[^>()]*>)?\s*\(/g)) {
    if (!out.has('default')) out.set('default', paramsAt(text, (match.index ?? 0) + match[0].length - 1))
  }
  for (const match of text.matchAll(/\bexport\s*(?:type\s*)?\{([^}]*)\}/g)) {
    for (const item of (match[1] ?? '').split(',')) {
      const [from, as] = item.trim().split(/\s+as\s+/)
      if (from === undefined || from === '' || !local.has(from)) continue
      const name = as ?? from
      if (!out.has(name)) out.set(name, local.get(from))
    }
  }
  const commonJs = new RegExp(`\\b(?:module\\.)?exports\\.(${IDENT})\\s*=\\s*(?:async\\s+)?(?:function\\*?\\s*(?:${IDENT})?\\s*\\(|\\(|(${IDENT})\\s*=>|(${IDENT}))`, 'g')
  for (const match of text.matchAll(commonJs)) {
    const name = match[1] as string
    if (out.has(name)) continue
    const end = (match.index ?? 0) + match[0].length
    out.set(name, match[2] !== undefined ? [match[2]] : match[3] !== undefined ? local.get(match[3]) : paramsAt(text, end - 1))
  }
  return [...out].map(([name, params]) => ({ name, params }))
}

/** A `name(params)` mention in a seam invariant; `plain` when every parameter is a bare identifier. */
export type InvariantSignature = ExportSignature & { plain: boolean }

/** `name(params)` mentions in a seam invariant (not `obj.method(`, not `word (`); params undefined for `name()`. */
export function invariantSignatures(invariant: string): InvariantSignature[] {
  const out: InvariantSignature[] = []
  for (const match of invariant.matchAll(new RegExp(`(^|[^.\\w$])(${IDENT})\\(`, 'g'))) {
    const name = match[2] as string
    const open = (match.index ?? 0) + match[0].length - 1
    const close = closingIndex(invariant, open)
    if (close < 0 || out.some(sig => sig.name === name)) continue
    const parts = splitParams(invariant.slice(open + 1, close))
    const plain = parts.every(part => new RegExp(`^(?:\\.\\.\\.)?${IDENT}\\??\\s*(?:[:=].*)?$`).test(part))
    out.push({ name, params: parts.length === 0 ? undefined : parts.map(paramName), plain })
  }
  return out
}

function oneLine(text: string, max = 200): string {
  const flat = text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`
}

/**
 * FIX-LIVE-4c: the code of a JS/TS text, a small lexical pass (no parser): comments are blanked by
 * stripComments, then every string / template literal body (escapes honoured, `${}` included) too.
 */
export function codeOnly(text: string): string {
  const code = stripComments(text, 'js')
  let out = ''
  let i = 0
  while (i < code.length) {
    const c = code[i] as string
    if (c !== '"' && c !== "'" && c !== '`') {
      out += c
      i++
      continue
    }
    let j = i + 1
    while (j < code.length && code[j] !== c && (c === '`' || code[j] !== '\n')) j += code[j] === '\\' ? 2 : 1
    const end = Math.min(j, code.length)
    const closed = code[end] === c
    out += c + code.slice(i + 1, end).replace(/[^\n]/g, ' ') + (closed ? c : '')
    i = closed ? end + 1 : end
  }
  return out
}

/** The post-wave seam check: pure apart from `readFile`, $0. */
export function checkSeams(input: SeamCheckInput): SeamCheckResult {
  const drift: SeamDrift[] = []
  const add = (entry: SeamDrift): void => {
    if (drift.some(other => other.task_id === entry.task_id && other.file === entry.file && other.reason === entry.reason)) return
    drift.push({ ...entry, reason: oneLine(entry.reason) })
  }
  const seamTasks = input.nextWaveTasks.flatMap(task => (task.spec_card?.seam_contract === undefined ? [] : [{ task_id: task.task_id, seam: task.spec_card.seam_contract }]))
  for (const { task_id, seam } of seamTasks) {
    const sources = seam.upstream_files.map(file => ({ file, text: input.readFile(file) }))
    for (const { file, text } of sources) if (text === undefined) add({ task_id, file, reason: `upstream file ${file} is missing from the merged tree` })
    const exported = sources.flatMap(({ file, text }) => (text === undefined ? [] : exportSignatures(text).map(sig => ({ file, sig }))))
    for (const want of invariantSignatures(seam.invariant)) {
      const found = exported.find(entry => entry.sig.name === want.name)
      if (found === undefined) {
        const name = want.name.replace(/\$/g, '\\$')
        const declared = sources.some(({ text }) => text !== undefined && new RegExp(`(^|[^.\\w$])${name}\\b`).test(text))
        // FIX-LIVE-4b: a bare `max(` the upstream file only calls as a member (`Math.max(`) names a
        // library call in prose, not one of its exports (an export renamed away stays drift).
        // FIX-LIVE-4c: only a call in code counts, never one inside a comment or a string.
        const member = sources.some(({ text }) => text !== undefined && new RegExp(`\\.\\s*${name}\\s*\\(`).test(codeOnly(text)))
        if (!declared && !member) add({ task_id, file: seam.upstream_files.join(','), reason: `${want.name} is not exported by ${seam.upstream_files.join(', ')} (invariant: ${seam.invariant})` })
        continue
      }
      const have = found.sig.params
      if (want.params === undefined || have === undefined) continue
      const got = `${want.name}(${have.join(', ')})`
      if (have.length !== want.params.length) {
        add({ task_id, file: found.file, reason: `${got} in ${found.file} takes ${have.length} params; invariant says ${want.name}(${want.params.join(', ')})` })
      } else if (want.plain && have.some((name, i) => name !== want.params?.[i] && name !== '{}' && name !== '[]')) {
        add({ task_id, file: found.file, reason: `${got} in ${found.file} differs from invariant ${want.name}(${want.params.join(', ')})` })
      }
    }
  }
  for (const result of input.mergedResults) {
    for (const signal of result.friction_signals ?? []) {
      const named = seamTasks.filter(({ seam }) => seam.upstream_files.some(file => signal.includes(file)))
      const mismatch = CONTRACT_MISMATCH.test(signal)
      const touched = mismatch ? seamTasks.filter(({ seam }) => seam.upstream_files.some(file => result.files_changed.includes(file))) : []
      const targets = [...new Set([...named, ...touched].map(entry => entry.task_id))]
      // Worker text, not verified code: no tag-shaped brackets, one short line, marked as a report.
      const reason = `${result.task_id} friction: ${oneLine(signal.replace(/[<>]/g, ' '), SEAM_REPORT_MAX_CHARS)}`
      if (targets.length > 0) for (const task_id of targets) add({ task_id, file: result.files_changed.join(',') || '-', reason, source: 'worker' })
      else if (mismatch) add({ task_id: result.task_id, file: result.files_changed.join(',') || '-', reason, source: 'worker' })
    }
  }
  const capped = drift.slice(0, SEAM_DRIFT_MAX)
  return { clean: capped.length === 0, drift: capped }
}

/** One prompt line per drift entry. */
export function seamDriftLines(drift: readonly SeamDrift[]): string[] {
  return drift.map(entry => oneLine(`${entry.task_id} [${entry.file}]: ${entry.reason}`, 240))
}

// ---------------------------------------------------------------------------------------------
// v0.1.17: carrying a later wave's edit_slices across an earlier wave's edits of the same monolith

/** One moved slice: `from` and `to` as `a..b`, and how it was found again. */
export type SliceDrift = { path: string; label?: string; from: string; to: string; how: 'label' | 'delta' }

/**
 * The slices re-anchored from the commit their receipt measured to the merged head: a slice a hunk
 * overlapped or deleted whose `label` names one declaration in the new text follows that declaration
 * (its span); otherwise its endpoints move by the wave diff's line deltas (an EOF append stays at the new EOF). Slices whose
 * lines are all gone and whose label is not found keep their delta-mapped start as a one-line window.
 */
export function reanchorEditSlices(
  slices: EditSlices,
  hunksOf: (path: string) => readonly Hunk[] | undefined,
  readNew: (path: string) => string | undefined,
  oldTotalOf: (path: string) => number | undefined,
): { slices: EditSlices; drift: SliceDrift[] } {
  const out: EditSlices = {}
  const drift: SliceDrift[] = []
  for (const path of Object.keys(slices).sort()) {
    const list = slices[path] ?? []
    const hunks = hunksOf(path)
    if (hunks === undefined || hunks.length === 0) {
      out[path] = list.map(slice => ({ ...slice }))
      continue
    }
    const text = readNew(path)
    const map = text === undefined ? undefined : buildSymbolMap(path, text)
    const newTotal = map?.totalLines ?? 0
    const oldTotal = oldTotalOf(path) ?? 0
    out[path] = list.map(slice => {
      const symbol = slice.label === undefined ? undefined : map?.symbols.filter(item => item.name === slice.label)
      const moved = reanchorRange(slice.start_line, Math.min(slice.end_line, Math.max(slice.start_line, oldTotal)), hunks)
      let next: EditSlice
      let how: SliceDrift['how'] = 'delta'
      // v0.1.18: a slice no hunk touched maps exactly by delta; its label is followed only when a hunk
      // overlapped or deleted it (a far hunk used to widen a partial-method slice to the whole method).
      if (symbol !== undefined && symbol.length === 1 && moved.kind !== 'unchanged' && moved.kind !== 'shifted') {
        const found = symbol[0] as SymbolSpan
        next = { start_line: found.start, end_line: found.end, label: slice.label as string }
        how = 'label'
      } else {
        const start = Math.max(1, moved.start)
        const end = slice.end_line > oldTotal && oldTotal > 0 ? newTotal + 1 : Math.max(start, moved.end)
        next = { start_line: start, end_line: end, ...(slice.label === undefined ? {} : { label: slice.label }) }
      }
      if (next.start_line !== slice.start_line || next.end_line !== slice.end_line) {
        drift.push({ path, ...(slice.label === undefined ? {} : { label: slice.label }), from: `${slice.start_line}..${slice.end_line}`, to: `${next.start_line}..${next.end_line}`, how })
      }
      return next
    })
  }
  return { slices: out, drift }
}
