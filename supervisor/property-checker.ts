// Zero-trust BFS block/seam property checker (0 model tokens). A model module describes a small
// state machine whose actions call REAL production exports; the checker explores every reachable
// state breadth-first and refuses any shortcut that would let a model pass without testing code:
//
// 1. Real-export binding: `targetExports` name repo-relative production modules (never test dirs,
//    test files or `.swarm/`; realpath-confined to --repo: TARGET_EXPORT_INVALID_PATH). Each symbol
//    must be an exported function; the model receives counting wrappers via `bind(exports)` (keyed
//    by modulePath, then symbol). Zero real calls made from inside `step` over the whole run, or a
//    missing symbol, is SHADOW_MODEL_NO_TARGET_CALL. Calls made in `bind` or elsewhere never count.
// 2. Boundary injection: InputDescriptors (`{ kind, values, min?, max?, injectBoundaries? }`) are
//    expanded by `expandInputs` (numbers: 0, -1, 1, -0.5, 0.5 and min, max, min-1, max+1; integers:
//    the integral ones; strings: "" and " "; arrays: [] and [first, first]). Raw arrays are used as-is.
// 3. Refusal + deep immutability: every (action, input) is tried at every visited state on a
//    structuredClone. Precondition false: step must refuse AND leave its state argument unchanged
//    (canonicalSerialize) or SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION. Precondition true:
//    no throw (STEP_THREW_ON_VALID_PRECONDITION), no refusal (STEP_REFUSED_ON_VALID_PRECONDITION),
//    postcondition (POSTCONDITION_FAILED), every invariant (INVARIANT_VIOLATED, also on initial
//    states) and the seam handoff (SEAM_HANDOFF_VIOLATED). A throwing invariant/postcondition/handoff
//    counts as false. The first safety failure stops BFS: its trace is a shortest one.
// 4. Non-vacuity: < 2 states (VACUOUS_STATE_SPACE), an action with 0 valid transitions
//    (VACUOUS_DEAD_TRANSITION), or one with 0 refused calls unless `allowTotalPrecondition`
//    (VACUOUS_UNEXERCISED_GUARD) fails the run. v0.1.16: an invariant, postcondition or seam
//    handoff that returns true without reading its arguments, or a model with no real check at all,
//    is VACUOUS_CONSTANT_CHECK; with `coveredFiles` (the verify ledger), zero real calls into a
//    covered file is SHADOW_MODEL_NO_TARGET_CALL.
// 5. Liveness (`liveness: { name: { isGoal, fairness?, required? } }`): on a complete graph, every
//    reachable state must be able to reach a goal (weak, default); 'strict' also rejects any
//    reachable cycle of non-goal states. Violations are LIVENESS_DEAD_END_OR_TRAP_SCC with a shortest
//    stem plus a cycle (Tarjan SCC) or "dead end". A truncated graph (max states/depth) is 'bounded'
//    and liveness 'undecided_on_bounded'; BOUNDED_CANNOT_DECIDE_LIVENESS when liveness is required.
// 6. Receipt: one `[CSWARM_PROPERTY_RECEIPT] <canonical json>` line, parsed back by the proof ledger.
//
// Step return normalization (in this order):
//   step throws                                  -> refusal
//   model.isRefusal(returned) is true            -> refusal
//   `{ refused: true }`                          -> refusal
//   `{ __cswarm_next: State, result?: unknown }` -> next state + result (for postcondition/handoff)
//   `undefined`                                  -> the (mutated) clone step was given is the next state
//   anything else                                -> the next state itself (result undefined)
// Seam: `seam.handoffInvariant` applies to every transition, unless some `seam.blocks` entry names
// an action, in which case only to transitions of the actions listed in `seam.blocks`.
// assurance_level is 'exhaustive' only when the whole reachable space was explored (no cap hit, no
// early stop) and non-vacuity held; otherwise 'bounded'. ok:false never upgrades it.
import { realpathSync, statSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import { canonicalJson } from '../shared/canonical'
import { isTestFilePath } from './anti-slack'
import { CswarmError, isEntryPoint, messageOf } from './support'

export const PROPERTY_RECEIPT_TAG = '[CSWARM_PROPERTY_RECEIPT]'
export const NEXT_STATE_MARKER = '__cswarm_next'
export const DEFAULT_MAX_STATES = 5000
export const DEFAULT_MAX_DEPTH = 30
const MAX_TEXT = 2000
const MAX_TRACE = 200
const MAX_INPUT_TEXT = 200

export const PROPERTY_FAILURE_CODES = [
  'MODEL_INVALID',
  'TARGET_EXPORT_INVALID_PATH',
  'SHADOW_MODEL_NO_TARGET_CALL',
  'SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION',
  'STEP_THREW_ON_VALID_PRECONDITION',
  'STEP_REFUSED_ON_VALID_PRECONDITION',
  'POSTCONDITION_FAILED',
  'INVARIANT_VIOLATED',
  'SEAM_HANDOFF_VIOLATED',
  'VACUOUS_STATE_SPACE',
  'VACUOUS_DEAD_TRANSITION',
  'VACUOUS_UNEXERCISED_GUARD',
  'VACUOUS_CONSTANT_CHECK',
  'LIVENESS_DEAD_END_OR_TRAP_SCC',
  'BOUNDED_CANNOT_DECIDE_LIVENESS',
  'PROPERTY_MODEL_INSENSITIVE_TO_MUTANTS',
  'MODEL_SIX_QUESTIONS_INCOMPLETE',
] as const
export type PropertyFailureCode = (typeof PROPERTY_FAILURE_CODES)[number]

export type AssuranceLevel = 'exhaustive' | 'bounded'
export type LivenessVerdict = 'proved' | 'violated' | 'undecided_on_bounded' | 'none'

export type InputDescriptor = {
  kind: 'number' | 'integer' | 'string' | 'array'
  values: unknown[]
  min?: number
  max?: number
  injectBoundaries?: boolean
}

type State = unknown
type AnyFn = (...args: never[]) => unknown

export type ModelAction = {
  inputs: unknown[] | InputDescriptor
  precondition(state: State, input: unknown): boolean
  step(state: State, input: unknown): unknown
  postcondition?(before: State, input: unknown, after: State, result: unknown): boolean
  allowTotalPrecondition?: boolean
}

export type PropertyModel = {
  name?: string
  targetExports: Array<{ modulePath: string; symbols: string[] }>
  bind(exports: Record<string, Record<string, AnyFn>>): unknown
  initialStates: State[] | (() => State[])
  actions: Record<string, ModelAction>
  invariants: Record<string, (state: State) => boolean>
  liveness?: Record<string, { isGoal(state: State): boolean; fairness?: 'weak' | 'strict'; required?: boolean }>
  seam?: { blocks: string[]; handoffInvariant(before: State, action: string, input: unknown, after: State, result: unknown): boolean }
  isRefusal?(returned: unknown): boolean
}

/** One step of a counterexample; `input` is its canonicalSerialize form (bounded). */
export type TraceStep = { action: string; input: string }

export type Counterexample = {
  /** canonicalSerialize of the initial state the trace starts from. */
  initial: string
  trace: TraceStep[]
  /** The offending state (before the failing call, or the violating state). */
  state: string
  cycle?: TraceStep[]
  dead_end?: boolean
  trace_truncated?: boolean
}

export type PropertyCheckResult = {
  ok: boolean
  code: PropertyFailureCode | null
  message: string
  model: string
  assurance_level: AssuranceLevel
  liveness_verdict: LivenessVerdict
  states_visited: number
  transitions_checked: number
  refusals_checked: number
  truncated: boolean
  frontier_remaining: number
  max_depth_reached: number
  actions: Record<string, { valid: number; refused: number }>
  /** `${modulePath}#${symbol}` -> real calls made from inside step. */
  target_calls: Record<string, number>
  target_files: string[]
  failures: Array<{ code: PropertyFailureCode; message: string }>
  counterexample?: Counterexample
}

export type PropertyCheckOptions = {
  modelPath: string
  /** Worktree or repo root that targetExports are confined to. Default: cwd. */
  repo?: string
  maxStates?: number
  maxDepth?: number
  requireLiveness?: boolean
  /** v0.1.16 verify ledger: the model's named export (`verify/models/<block>.model.mjs#<export>`); default: `default`, then `model`. */
  exportName?: string
  /** v0.1.16 verify ledger: a fresh module graph (the model, its targets and every file module they import, node_modules aside), so a planted mutant is re-read, never cached. */
  importNonce?: string
  /** v0.1.16 block models: refuse a model that leaves one of the six questions unanswered (sixQuestionGaps). */
  requireSixQuestions?: boolean
  /** v0.1.16 verify ledger: the row's covered files; a model that never calls an export of one is SHADOW_MODEL_NO_TARGET_CALL. */
  coveredFiles?: readonly string[]
}

export type PropertyReceipt = {
  schema: 1
  model: string
  ok: boolean
  code: string | null
  target_files: string[]
  assurance_level: AssuranceLevel
  states_visited: number
  transitions_checked: number
  refusals_checked: number
  liveness_verdict: LivenessVerdict
  truncated: boolean
  frontier_remaining: number
  target_calls: Record<string, number>
}

// ---------------------------------------------------------------------------------------------
// Canonical serialization, inputs, SCC

function clip(text: string, max = MAX_TEXT): string {
  return text.length <= max ? text : `${text.slice(0, max - 15)}...[truncated]`
}

/**
 * Deterministic, total serialization for state comparison: sorted object keys, and distinct
 * spellings for undefined, NaN, ±Infinity, -0, bigint, Date, Map/Set (sorted entries), typed
 * arrays, class instances (`Name{...}`), array holes, functions, symbols and cycles.
 */
export function canonicalSerialize(value: unknown): string {
  const ancestors = new Set<object>()
  const encode = (v: unknown): string => {
    switch (typeof v) {
      case 'undefined':
        return 'undefined'
      case 'boolean':
        return v ? 'true' : 'false'
      case 'string':
        return JSON.stringify(v)
      case 'bigint':
        return `${v.toString()}n`
      case 'symbol':
        return `Symbol(${JSON.stringify(v.description ?? '')})`
      case 'function':
        return `Function(${JSON.stringify(v.name)})`
      case 'number':
        if (Number.isNaN(v)) return 'NaN'
        if (v === Infinity) return 'Infinity'
        if (v === -Infinity) return '-Infinity'
        if (Object.is(v, -0)) return '-0'
        return JSON.stringify(v)
    }
    if (v === null) return 'null'
    const obj = v as object
    if (ancestors.has(obj)) return '<cycle>'
    ancestors.add(obj)
    try {
      if (Array.isArray(obj)) {
        const items: string[] = []
        for (let i = 0; i < obj.length; i++) items.push(i in obj ? encode(obj[i]) : '<hole>')
        return `[${items.join(',')}]`
      }
      if (obj instanceof Date) return `Date(${Number.isNaN(obj.getTime()) ? 'Invalid' : obj.toISOString()})`
      if (obj instanceof Map) {
        const entries = [...obj.entries()].map(([k, x]) => `${encode(k)}=>${encode(x)}`).sort()
        return `Map{${entries.join(',')}}`
      }
      if (obj instanceof Set) return `Set{${[...obj].map(encode).sort().join(',')}}`
      if (ArrayBuffer.isView(obj)) {
        const bytes = new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength)
        return `${obj.constructor.name}<${Buffer.from(bytes).toString('hex')}>`
      }
      if (obj instanceof RegExp) return `RegExp(${String(obj)})`
      const proto: unknown = Object.getPrototypeOf(obj)
      const prefix = proto === Object.prototype || proto === null ? '' : ((obj as { constructor?: { name?: string } }).constructor?.name ?? 'Object')
      const record = obj as Record<string, unknown>
      const members = Object.keys(record)
        .sort()
        .map(key => `${JSON.stringify(key)}:${encode(record[key])}`)
      return `${prefix}{${members.join(',')}}`
    } finally {
      ancestors.delete(obj)
    }
  }
  return encode(value)
}

export function isInputDescriptor(value: unknown): value is InputDescriptor {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as { kind?: unknown }).kind === 'string' && Array.isArray((value as { values?: unknown }).values)
}

/** User values first, then boundary cases; deduped by canonicalSerialize. Raw arrays as-is. */
export function expandInputs(descriptor: unknown[] | InputDescriptor): unknown[] {
  if (Array.isArray(descriptor)) return [...descriptor]
  if (!isInputDescriptor(descriptor)) throw new CswarmError('MODEL_INVALID', 'inputs must be an array or an InputDescriptor { kind, values }')
  const { kind, values, min, max } = descriptor
  const extra: unknown[] = []
  if (descriptor.injectBoundaries !== false) {
    if (kind === 'number' || kind === 'integer') {
      const generic = [0, -1, 1, -0.5, 0.5]
      const lo = min ?? -Infinity
      const hi = max ?? Infinity
      extra.push(...generic.filter(n => n >= lo - 1 && n <= hi + 1))
      if (min !== undefined) extra.push(min, min - 1)
      if (max !== undefined) extra.push(max, max + 1)
      if (kind === 'integer') extra.splice(0, extra.length, ...extra.filter(n => Number.isInteger(n)))
    } else if (kind === 'string') {
      extra.push('', ' ')
    } else if (kind === 'array') {
      extra.push([])
      const firstArray = values.find((v): v is unknown[] => Array.isArray(v) && v.length > 0)
      if (firstArray !== undefined) extra.push([firstArray[0], firstArray[0]])
    } else {
      throw new CswarmError('MODEL_INVALID', `unknown input kind ${JSON.stringify(kind)}`)
    }
  }
  const seen = new Set<string>()
  const out: unknown[] = []
  for (const v of [...values, ...extra]) {
    const key = canonicalSerialize(v)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(v)
  }
  return out
}

/** Iterative Tarjan. `edges[v]` lists v's successors. Components come out in reverse topological order. */
export function tarjanScc(nodeCount: number, edges: ReadonlyArray<ReadonlyArray<number>>): number[][] {
  const index = new Int32Array(nodeCount).fill(-1)
  const low = new Int32Array(nodeCount)
  const onStack = new Uint8Array(nodeCount)
  const stack: number[] = []
  const components: number[][] = []
  let next = 0
  for (let root = 0; root < nodeCount; root++) {
    if (index[root] !== -1) continue
    const work: Array<[number, number]> = [[root, 0]]
    index[root] = low[root] = next++
    stack.push(root)
    onStack[root] = 1
    while (work.length > 0) {
      const frame = work[work.length - 1] as [number, number]
      const [v, i] = frame
      const succ = edges[v] ?? []
      if (i < succ.length) {
        frame[1] = i + 1
        const w = succ[i] as number
        if (index[w] === -1) {
          index[w] = low[w] = next++
          stack.push(w)
          onStack[w] = 1
          work.push([w, 0])
        } else if (onStack[w] === 1) {
          low[v] = Math.min(low[v] as number, index[w] as number)
        }
        continue
      }
      work.pop()
      const parent = work[work.length - 1]
      if (parent !== undefined) low[parent[0]] = Math.min(low[parent[0]] as number, low[v] as number)
      if (low[v] === index[v]) {
        const component: number[] = []
        let w: number
        do {
          w = stack.pop() as number
          onStack[w] = 0
          component.push(w)
        } while (w !== v)
        components.push(component.sort((a, b) => a - b))
      }
    }
  }
  return components
}

// ---------------------------------------------------------------------------------------------
// Target binding

const TEST_SEGMENTS: ReadonlySet<string> = new Set(['test', 'tests', '__tests__', 'spec', 'specs'])

function badTargetPath(rel: string): string | undefined {
  const parts = rel.split('/')
  if (parts.includes('.swarm')) return 'is under .swarm/'
  if (isTestFilePath(rel) || parts.slice(0, -1).some(p => TEST_SEGMENTS.has(p))) return 'is a test file or under a test directory'
  return undefined
}

class CheckFailure extends Error {
  constructor(
    readonly code: PropertyFailureCode,
    message: string,
    readonly counterexample?: Counterexample,
  ) {
    super(message)
  }
}

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/')
}

function resolveTarget(repoReal: string, modulePath: unknown): { abs: string; rel: string } {
  if (typeof modulePath !== 'string' || modulePath === '' || isAbsolute(modulePath) || modulePath.includes('\0')) {
    throw new CheckFailure('TARGET_EXPORT_INVALID_PATH', `targetExports modulePath ${JSON.stringify(modulePath)} must be a non-empty repo-relative path`)
  }
  const declared = toPosix(modulePath)
  if (declared.split('/').includes('..')) throw new CheckFailure('TARGET_EXPORT_INVALID_PATH', `${modulePath} escapes the repo`)
  const declaredBad = badTargetPath(declared)
  if (declaredBad !== undefined) throw new CheckFailure('TARGET_EXPORT_INVALID_PATH', `${modulePath} ${declaredBad}`)
  let real: string
  try {
    real = realpathSync(resolve(repoReal, modulePath))
  } catch {
    throw new CheckFailure('TARGET_EXPORT_INVALID_PATH', `${modulePath} does not exist in ${repoReal}`)
  }
  const rel = relative(repoReal, real)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new CheckFailure('TARGET_EXPORT_INVALID_PATH', `${modulePath} resolves outside the repo (${real})`)
  const relPosix = toPosix(rel)
  const bad = badTargetPath(relPosix)
  if (bad !== undefined) throw new CheckFailure('TARGET_EXPORT_INVALID_PATH', `${modulePath} resolves to ${relPosix}, which ${bad}`)
  if (!statSync(real).isFile()) throw new CheckFailure('TARGET_EXPORT_INVALID_PATH', `${modulePath} is not a file`)
  return { abs: real, rel: relPosix }
}

// ---------------------------------------------------------------------------------------------
// The checker

type Node = { key: string; state: State; depth: number; parent: number; via: TraceStep | undefined; initial: number }

type Outcome = { refused: true } | { refused: false; next: State; result: unknown }

function isFn(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === 'function'
}

function clone<T>(value: T, what: string): T {
  try {
    return structuredClone(value)
  } catch (error) {
    throw new CheckFailure('MODEL_INVALID', `${what} is not structured-cloneable: ${messageOf(error)}`)
  }
}

function truthy(fn: () => unknown): boolean {
  try {
    return fn() === true
  } catch {
    return false
  }
}

function emptyResult(model: string): PropertyCheckResult {
  return {
    ok: false,
    code: null,
    message: '',
    model,
    assurance_level: 'bounded',
    liveness_verdict: 'none',
    states_visited: 0,
    transitions_checked: 0,
    refusals_checked: 0,
    truncated: false,
    frontier_remaining: 0,
    max_depth_reached: 0,
    actions: {},
    target_calls: {},
    target_files: [],
    failures: [],
  }
}

function validateModel(raw: unknown): PropertyModel {
  if (typeof raw !== 'object' || raw === null) throw new CheckFailure('MODEL_INVALID', 'the model module must export a model object (default or `model`)')
  const m = raw as Record<string, unknown>
  if (!Array.isArray(m.targetExports) || m.targetExports.length === 0) {
    throw new CheckFailure('SHADOW_MODEL_NO_TARGET_CALL', 'targetExports is required and must name at least one real production module')
  }
  for (const t of m.targetExports as unknown[]) {
    const entry = t as { modulePath?: unknown; symbols?: unknown }
    if (typeof t !== 'object' || t === null || !Array.isArray(entry.symbols) || entry.symbols.length === 0 || !entry.symbols.every(s => typeof s === 'string')) {
      throw new CheckFailure('SHADOW_MODEL_NO_TARGET_CALL', `targetExports entry ${clip(canonicalSerialize(t), 200)} must have { modulePath, symbols: [non-empty string list] }`)
    }
  }
  if (!isFn(m.bind)) throw new CheckFailure('SHADOW_MODEL_NO_TARGET_CALL', 'the model must have bind(exports) to receive the real target exports')
  return raw as PropertyModel
}

function validateShape(m: PropertyModel): void {
  if (typeof m.actions !== 'object' || m.actions === null || Object.keys(m.actions).length === 0) throw new CheckFailure('MODEL_INVALID', 'actions must be a non-empty object')
  for (const [name, a] of Object.entries(m.actions)) {
    if (typeof a !== 'object' || a === null || !isFn(a.precondition) || !isFn(a.step)) throw new CheckFailure('MODEL_INVALID', `action ${name} needs precondition and step functions`)
    if (a.postcondition !== undefined && !isFn(a.postcondition)) throw new CheckFailure('MODEL_INVALID', `action ${name}: postcondition must be a function`)
  }
  if (typeof m.invariants !== 'object' || m.invariants === null || Object.values(m.invariants).some(f => !isFn(f))) throw new CheckFailure('MODEL_INVALID', 'invariants must be an object of functions')
  if (m.liveness !== undefined && (typeof m.liveness !== 'object' || m.liveness === null || Object.values(m.liveness).some(l => typeof l !== 'object' || l === null || !isFn(l.isGoal)))) {
    throw new CheckFailure('MODEL_INVALID', 'liveness must map names to { isGoal(state) }')
  }
  if (m.seam !== undefined && (typeof m.seam !== 'object' || m.seam === null || !isFn(m.seam.handoffInvariant) || !Array.isArray(m.seam.blocks))) {
    throw new CheckFailure('MODEL_INVALID', 'seam must be { blocks: string[], handoffInvariant(...) }')
  }
  if (m.isRefusal !== undefined && !isFn(m.isRefusal)) throw new CheckFailure('MODEL_INVALID', 'isRefusal must be a function')
}

/**
 * v0.1.16 anti-tautology: true when `fn` returns true without reading any of its `arity`
 * arguments. Each argument is a tripwire Proxy whose every trap records the touch and throws, so a
 * real check (`s => s.used <= s.limit`) touches one, and `() => true` or `(s) => 1 === 1` does not.
 */
export function isConstantTrueCheck(fn: unknown, arity: number): boolean {
  if (!isFn(fn)) return false
  let touched = false
  const trip = (): never => {
    touched = true
    throw new Error('cswarm tripwire')
  }
  const traps = ['get', 'has', 'ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'setPrototypeOf', 'set', 'defineProperty', 'deleteProperty', 'isExtensible', 'preventExtensions'] as const
  const handler = Object.fromEntries(traps.map(trap => [trap, trip])) as ProxyHandler<object>
  let value: unknown
  try {
    value = fn(...Array.from({ length: arity }, () => new Proxy({}, handler)))
  } catch {
    return false
  }
  return !touched && value === true
}

/** The model's constant checks by name (`invariant x`, `postcondition of y`, `seam handoffInvariant`), and whether any real check is left. */
function constantChecks(m: PropertyModel): { constant: string[]; real: number } {
  const constant: string[] = []
  let real = 0
  const judge = (name: string, fn: unknown, arity: number): void => {
    if (isConstantTrueCheck(fn, arity)) constant.push(name)
    else real += 1
  }
  for (const name of Object.keys(m.invariants).sort()) judge(`invariant ${name}`, m.invariants[name], 1)
  for (const name of Object.keys(m.actions).sort()) {
    const post = (m.actions[name] as ModelAction).postcondition
    if (post !== undefined) judge(`postcondition of ${name}`, post, 4)
  }
  if (m.seam !== undefined) judge('seam handoffInvariant', m.seam.handoffInvariant, 5)
  for (const spec of Object.values(m.liveness ?? {})) if (!isConstantTrueCheck(spec.isGoal, 1)) real += 1
  return { constant, real }
}

function positiveInt(value: number | undefined, fallback: number, name: string, min: number): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min) throw new CswarmError('USAGE', `${name} must be an integer >= ${min}`)
  return value
}

/** Loads the model, binds the real exports, explores, and returns the verdict. Throws CswarmError USAGE only for bad options. */
export async function checkPropertyModel(options: PropertyCheckOptions): Promise<PropertyCheckResult> {
  const maxStates = positiveInt(options.maxStates, DEFAULT_MAX_STATES, 'maxStates', 1)
  const maxDepth = positiveInt(options.maxDepth, DEFAULT_MAX_DEPTH, 'maxDepth', 0)
  let repoReal: string
  try {
    repoReal = realpathSync(resolve(options.repo ?? process.cwd()))
    if (!statSync(repoReal).isDirectory()) throw new Error('not a directory')
  } catch (error) {
    throw new CswarmError('USAGE', `--repo ${options.repo ?? process.cwd()} is not a directory: ${messageOf(error)}`)
  }
  const modelAbs = resolve(options.modelPath)
  try {
    if (!statSync(modelAbs).isFile()) throw new Error('not a file')
  } catch (error) {
    throw new CswarmError('USAGE', `--model ${options.modelPath} is not a file: ${messageOf(error)}`)
  }

  const result = emptyResult(basename(modelAbs).replace(/\.[cm]?[jt]s$/, ''))
  const fail = (code: PropertyFailureCode, message: string, counterexample?: Counterexample): void => {
    result.failures.push({ code, message: clip(message) })
    if (result.code === null) {
      result.code = code
      result.message = clip(message)
      if (counterexample !== undefined) result.counterexample = counterexample
    }
  }

  let complete = false
  try {
    complete = await explore(modelAbs, repoReal, maxStates, maxDepth, options.requireLiveness === true, result, fail, options)
  } catch (error) {
    if (error instanceof CheckFailure) fail(error.code, error.message, error.counterexample)
    else fail('MODEL_INVALID', `model error: ${messageOf(error)}`)
  }
  result.ok = result.code === null
  if (result.ok) result.message = `${result.states_visited} states, ${result.transitions_checked} transitions, ${result.refusals_checked} refusals checked`
  const vacuous = result.failures.some(f => f.code.startsWith('VACUOUS_'))
  result.assurance_level = complete && !result.truncated && !vacuous ? 'exhaustive' : 'bounded'
  return result
}

const MUTANT_QUERY = /[?&]cswarm-mutant=[^&#]*/
let freshGraphHook = false
/**
 * v0.1.16 a fresh module graph per mutant run: once registered, a resolve hook gives every file:
 * module imported by a `?cswarm-mutant=<nonce>` module the same query, so a helper the target
 * imports (not only the model and targetExports) is re-read from disk for each mutant instead of
 * served from Node's module cache. Packages under node_modules keep their single instance.
 */
function ensureFreshGraphHook(): void {
  if (freshGraphHook) return
  freshGraphHook = true
  registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context)
      const tag = context.parentURL === undefined ? null : MUTANT_QUERY.exec(context.parentURL)
      if (tag === null || !resolved.url.startsWith('file:') || resolved.url.includes('?') || resolved.url.includes('/node_modules/')) return resolved
      return { ...resolved, url: `${resolved.url}?${tag[0].slice(1)}` }
    },
  })
}

async function explore(
  modelAbs: string,
  repoReal: string,
  maxStates: number,
  maxDepth: number,
  requireLiveness: boolean,
  result: PropertyCheckResult,
  fail: (code: PropertyFailureCode, message: string, counterexample?: Counterexample) => void,
  options: Pick<PropertyCheckOptions, 'exportName' | 'importNonce' | 'requireSixQuestions' | 'coveredFiles'> = {},
): Promise<boolean> {
  if (options.importNonce !== undefined) ensureFreshGraphHook()
  const fresh = (href: string): string => (options.importNonce === undefined ? href : `${href}?cswarm-mutant=${encodeURIComponent(options.importNonce)}`)
  const mod = (await import(fresh(pathToFileURL(modelAbs).href))) as Record<string, unknown>
  if (options.exportName !== undefined && !Object.hasOwn(mod, options.exportName)) throw new CheckFailure('MODEL_INVALID', `the model file has no export named ${clip(options.exportName, 80)}`)
  const raw = options.exportName === undefined ? (mod.default ?? mod.model) : mod[options.exportName]
  let model = validateModel(raw)
  if (typeof model.name === 'string' && model.name !== '') result.model = clip(model.name, 200)

  // 1. Real-export binding.
  const counts: Record<string, number> = {}
  let counting = false
  const wrapped: Record<string, Record<string, AnyFn>> = {}
  const files = new Set<string>()
  for (const target of model.targetExports) {
    const { abs, rel } = resolveTarget(repoReal, target.modulePath)
    files.add(rel)
    const real = (await import(fresh(pathToFileURL(abs).href))) as Record<string, unknown>
    const bucket = (wrapped[target.modulePath] ??= {})
    for (const symbol of target.symbols) {
      const fn = real[symbol]
      if (!isFn(fn)) throw new CheckFailure('SHADOW_MODEL_NO_TARGET_CALL', `${rel} does not export a function named ${symbol}`)
      const key = `${rel}#${symbol}`
      counts[key] = 0
      bucket[symbol] = function (this: unknown, ...args: unknown[]): unknown {
        if (counting) counts[key] = (counts[key] ?? 0) + 1
        return new.target === undefined ? fn.apply(this, args) : Reflect.construct(fn, args, new.target)
      } as AnyFn
    }
  }
  result.target_files = [...files].sort()
  result.target_calls = counts
  const bound = model.bind(wrapped)
  if (typeof bound === 'object' && bound !== null) {
    const { targetExports: _ignored, ...overrides } = bound as Record<string, unknown>
    model = { ...model, ...(overrides as Partial<PropertyModel>) }
  }
  // The six questions are asked of the bound model: bind() may supply actions, invariants or liveness.
  const gaps = options.requireSixQuestions === true ? sixQuestionGaps(model) : []
  if (gaps.length > 0) throw new CheckFailure('MODEL_SIX_QUESTIONS_INCOMPLETE', `the block model leaves ${gaps.join(', ')} unanswered (state, transitions, preconditions, postconditions, invariants, liveness)`)
  validateShape(model)
  const checks = constantChecks(model)
  if (checks.constant.length > 0) throw new CheckFailure('VACUOUS_CONSTANT_CHECK', `${checks.constant.join(', ')} return${checks.constant.length === 1 ? 's' : ''} true without reading the state: a constant check verifies nothing`)
  if (checks.real === 0) throw new CheckFailure('VACUOUS_CONSTANT_CHECK', 'the model checks nothing: no invariant, postcondition, seam handoff or liveness goal')

  const actionNames = Object.keys(model.actions).sort()
  const inputs = new Map<string, unknown[]>()
  for (const name of actionNames) {
    inputs.set(name, expandInputs((model.actions[name] as ModelAction).inputs))
    result.actions[name] = { valid: 0, refused: 0 }
  }
  const invariantNames = Object.keys(model.invariants).sort()
  const seamActions = model.seam === undefined ? undefined : model.seam.blocks.some(b => actionNames.includes(b)) ? new Set(model.seam.blocks) : undefined
  const livenessNames = Object.keys(model.liveness ?? {}).sort()

  const nodes: Node[] = []
  const byKey = new Map<string, number>()
  const edges: number[][] = []
  const edgeLabels: TraceStep[][] = []
  const dropped = new Set<string>()

  const trace = (id: number): { initial: string; steps: TraceStep[]; truncated: boolean } => {
    const steps: TraceStep[] = []
    let cur = nodes[id] as Node
    while (cur.via !== undefined) {
      steps.push(cur.via)
      cur = nodes[cur.parent] as Node
    }
    steps.reverse()
    const truncated = steps.length > MAX_TRACE
    return { initial: clip(cur.key), steps: truncated ? [...steps.slice(0, MAX_TRACE / 2), ...steps.slice(-MAX_TRACE / 2)] : steps, truncated }
  }
  const counterexample = (id: number, extra: TraceStep | undefined, state: string): Counterexample => {
    const t = trace(id)
    const steps = extra === undefined ? t.steps : [...t.steps, extra]
    return { initial: t.initial, trace: steps, state: clip(state), ...(t.truncated ? { trace_truncated: true } : {}) }
  }
  const violatedInvariant = (state: State): string | undefined =>
    invariantNames.find(n => !truthy(() => (model.invariants[n] as (s: State) => boolean)(clone(state, 'state'))))

  // Initial states.
  const initialRaw: unknown = typeof model.initialStates === 'function' ? (model.initialStates as () => State[])() : model.initialStates
  if (!Array.isArray(initialRaw) || initialRaw.length === 0) throw new CheckFailure('MODEL_INVALID', 'initialStates must be a non-empty array (or a function returning one)')
  for (const s of initialRaw) {
    const state = clone(s, 'initial state')
    const key = canonicalSerialize(state)
    if (byKey.has(key)) continue
    const bad = violatedInvariant(state)
    if (bad !== undefined) throw new CheckFailure('INVARIANT_VIOLATED', `invariant ${bad} is false on an initial state`, { initial: clip(key), trace: [], state: clip(key) })
    if (nodes.length >= maxStates) {
      dropped.add(key)
      continue
    }
    byKey.set(key, nodes.length)
    nodes.push({ key, state, depth: 0, parent: -1, via: undefined, initial: nodes.length })
    edges.push([])
    edgeLabels.push([])
  }

  const normalize = (returned: unknown, given: State): Outcome => {
    if (returned instanceof Promise) throw new CheckFailure('MODEL_INVALID', 'step must be synchronous (it returned a Promise)')
    if (model.isRefusal !== undefined && truthy(() => (model.isRefusal as (r: unknown) => boolean)(returned))) return { refused: true }
    if (typeof returned === 'object' && returned !== null) {
      if ((returned as { refused?: unknown }).refused === true) return { refused: true }
      if (Object.hasOwn(returned, NEXT_STATE_MARKER)) {
        const r = returned as Record<string, unknown>
        return { refused: false, next: r[NEXT_STATE_MARKER], result: r.result }
      }
    }
    return { refused: false, next: returned === undefined ? given : returned, result: undefined }
  }

  // 3. BFS with refusal, postcondition, invariant and seam checks.
  for (let id = 0; id < nodes.length; id++) {
    const node = nodes[id] as Node
    result.max_depth_reached = Math.max(result.max_depth_reached, node.depth)
    for (const name of actionNames) {
      const action = model.actions[name] as ModelAction
      for (const input of inputs.get(name) as unknown[]) {
        const via: TraceStep = { action: name, input: clip(canonicalSerialize(input), MAX_INPUT_TEXT) }
        let allowed: unknown
        try {
          allowed = action.precondition(clone(node.state, 'state'), clone(input, 'input'))
        } catch (error) {
          throw new CheckFailure('MODEL_INVALID', `precondition of ${name} threw: ${messageOf(error)}`, counterexample(id, via, node.key))
        }
        const given = clone(node.state, 'state')
        let outcome: Outcome
        let threw: unknown
        counting = true
        try {
          outcome = normalize(action.step(given, clone(input, 'input')), given)
        } catch (error) {
          if (error instanceof CheckFailure) throw error
          threw = error
          outcome = { refused: true }
        } finally {
          counting = false
        }
        if (allowed !== true) {
          const after = canonicalSerialize(given)
          if (!outcome.refused) {
            throw new CheckFailure('SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION', `${name}(${via.input}) has a false precondition but step did not refuse (no throw, no { refused: true })`, counterexample(id, via, node.key))
          }
          if (after !== node.key) {
            throw new CheckFailure('SILENT_NOOP_OR_MUTATION_ON_REFUSED_PRECONDITION', `${name}(${via.input}) refused but mutated its state: ${clip(after, 500)}`, counterexample(id, via, node.key))
          }
          result.refusals_checked++
          ;(result.actions[name] as { refused: number }).refused++
          continue
        }
        if (threw !== undefined) throw new CheckFailure('STEP_THREW_ON_VALID_PRECONDITION', `${name}(${via.input}) threw on a true precondition: ${messageOf(threw)}`, counterexample(id, via, node.key))
        if (outcome.refused) throw new CheckFailure('STEP_REFUSED_ON_VALID_PRECONDITION', `${name}(${via.input}) refused on a true precondition`, counterexample(id, via, node.key))
        const next = clone(outcome.next, 'next state')
        const nextKey = canonicalSerialize(next)
        if (action.postcondition !== undefined) {
          const post = action.postcondition
          if (!truthy(() => post(clone(node.state, 'state'), clone(input, 'input'), clone(next, 'state'), outcome.result))) {
            throw new CheckFailure('POSTCONDITION_FAILED', `postcondition of ${name}(${via.input}) is false; after = ${clip(nextKey, 500)}`, counterexample(id, via, node.key))
          }
        }
        const bad = violatedInvariant(next)
        if (bad !== undefined) throw new CheckFailure('INVARIANT_VIOLATED', `invariant ${bad} is false after ${name}(${via.input})`, counterexample(id, via, nextKey))
        const seam = model.seam
        if (seam !== undefined && (seamActions === undefined || seamActions.has(name))) {
          if (!truthy(() => seam.handoffInvariant(clone(node.state, 'state'), name, clone(input, 'input'), clone(next, 'state'), outcome.result))) {
            throw new CheckFailure('SEAM_HANDOFF_VIOLATED', `seam handoff invariant is false across ${name}(${via.input}); after = ${clip(nextKey, 500)}`, counterexample(id, via, node.key))
          }
        }
        result.transitions_checked++
        ;(result.actions[name] as { valid: number }).valid++
        let to = byKey.get(nextKey)
        if (to === undefined) {
          if (node.depth + 1 > maxDepth || nodes.length >= maxStates) {
            dropped.add(nextKey)
            result.truncated = true
            continue
          }
          to = nodes.length
          byKey.set(nextKey, to)
          nodes.push({ key: nextKey, state: next, depth: node.depth + 1, parent: id, via, initial: node.initial })
          edges.push([])
          edgeLabels.push([])
        }
        const out = edges[id] as number[]
        if (!out.includes(to)) {
          out.push(to)
          ;(edgeLabels[id] as TraceStep[]).push(via)
        }
      }
    }
  }
  if (dropped.size > 0) result.truncated = true
  result.states_visited = nodes.length
  result.frontier_remaining = dropped.size

  // 1 (cont). Real calls actually made.
  const totalCalls = Object.values(counts).reduce((a, b) => a + b, 0)
  if (totalCalls === 0) fail('SHADOW_MODEL_NO_TARGET_CALL', `no step ever called a real target export (${Object.keys(counts).join(', ')})`)
  else if (options.coveredFiles !== undefined) {
    const covered = new Set(options.coveredFiles)
    const called = Object.entries(counts).some(([key, n]) => n > 0 && covered.has(key.slice(0, key.lastIndexOf('#'))))
    if (!called) fail('SHADOW_MODEL_NO_TARGET_CALL', `no step ever called an export of a covered file (${[...covered].slice(0, 3).join(', ')}); the model only calls ${Object.keys(counts).filter(key => (counts[key] ?? 0) > 0).slice(0, 3).join(', ')}`)
  }

  // 4. Non-vacuity.
  if (nodes.length < 2) fail('VACUOUS_STATE_SPACE', `only ${nodes.length} state(s) reachable: the model explores nothing`)
  for (const name of actionNames) {
    const c = result.actions[name] as { valid: number; refused: number }
    if (c.valid === 0) fail('VACUOUS_DEAD_TRANSITION', `action ${name} never had a true precondition in any reachable state`)
    if (c.refused === 0 && (model.actions[name] as ModelAction).allowTotalPrecondition !== true) {
      fail('VACUOUS_UNEXERCISED_GUARD', `action ${name} was never refused: its guard is unexercised (set allowTotalPrecondition if it is total)`)
    }
  }

  // 5. Liveness.
  if (livenessNames.length === 0) {
    result.liveness_verdict = 'none'
  } else if (result.truncated) {
    result.liveness_verdict = 'undecided_on_bounded'
    const required = requireLiveness || livenessNames.some(n => model.liveness?.[n]?.required === true)
    if (required) fail('BOUNDED_CANNOT_DECIDE_LIVENESS', `exploration was truncated (${dropped.size} states beyond max states/depth): liveness ${livenessNames.join(', ')} cannot be decided`)
  } else {
    result.liveness_verdict = 'proved'
    for (const name of livenessNames) {
      const spec = model.liveness?.[name] as NonNullable<PropertyModel['liveness']>[string]
      const violation = checkLiveness(nodes, edges, edgeLabels, s => truthy(() => spec.isGoal(clone(s, 'state'))), spec.fairness === 'strict')
      if (violation === undefined) continue
      result.liveness_verdict = 'violated'
      const cx = counterexample(violation.node, undefined, (nodes[violation.node] as Node).key)
      if (violation.cycle !== undefined) cx.cycle = violation.cycle.slice(0, MAX_TRACE)
      else cx.dead_end = true
      fail(
        'LIVENESS_DEAD_END_OR_TRAP_SCC',
        `liveness ${name} (${spec.fairness ?? 'weak'}): ${violation.cycle === undefined ? 'a reachable dead end that is not a goal' : violation.strictCycle ? 'a reachable cycle of non-goal states' : 'a reachable trap SCC that can never reach a goal'}`,
        cx,
      )
    }
  }
  return true
}

type LivenessViolation = { node: number; cycle?: TraceStep[]; strictCycle?: boolean }

function checkLiveness(nodes: readonly Node[], edges: number[][], labels: TraceStep[][], isGoal: (s: State) => boolean, strict: boolean): LivenessViolation | undefined {
  const n = nodes.length
  const goal = nodes.map(node => isGoal(node.state))
  const reverse: number[][] = Array.from({ length: n }, () => [])
  edges.forEach((out, v) => out.forEach(w => (reverse[w] as number[]).push(v)))
  const canReach = new Uint8Array(n)
  const queue: number[] = []
  goal.forEach((g, v) => {
    if (g) {
      canReach[v] = 1
      queue.push(v)
    }
  })
  for (let i = 0; i < queue.length; i++) {
    for (const u of reverse[queue[i] as number] as number[]) {
      if (canReach[u] === 0) {
        canReach[u] = 1
        queue.push(u)
      }
    }
  }
  const cyclicIn = (subEdges: number[][]): Int32Array => {
    // component id for nodes in a non-trivial SCC (size > 1 or self-loop), else -1
    const comp = new Int32Array(n).fill(-1)
    tarjanScc(n, subEdges).forEach((c, i) => {
      const only = c[0] as number
      if (c.length > 1 || (subEdges[only] as number[]).includes(only)) for (const v of c) comp[v] = i
    })
    return comp
  }
  // Ids are BFS order, so the smallest qualifying id has the shortest stem.
  const full = cyclicIn(edges)
  for (let v = 0; v < n; v++) {
    if (canReach[v] === 1) continue
    if ((edges[v] as number[]).length === 0) return { node: v }
    if (full[v] !== -1) return { node: v, cycle: cycleWithin(v, edges, labels, full) }
  }
  if (strict) {
    const sub = edges.map((out, v) => (goal[v] ? [] : out.filter(w => !goal[w])))
    const comp = cyclicIn(sub)
    for (let v = 0; v < n; v++) if (!goal[v] && comp[v] !== -1) return { node: v, cycle: cycleWithin(v, sub, labels, comp, edges), strictCycle: true }
  }
  return undefined
}

/** Shortest labelled cycle from v back to v inside v's component. */
function cycleWithin(v: number, edges: number[][], labels: TraceStep[][], comp: Int32Array, labelEdges: number[][] = edges): TraceStep[] {
  const target = comp[v]
  const parent = new Map<number, [number, TraceStep]>()
  const queue = [v]
  const label = (from: number, to: number): TraceStep => (labels[from] as TraceStep[])[(labelEdges[from] as number[]).indexOf(to)] as TraceStep
  for (let i = 0; i < queue.length; i++) {
    const u = queue[i] as number
    for (const w of edges[u] as number[]) {
      if (comp[w] !== target) continue
      if (w === v) {
        const steps: TraceStep[] = [label(u, w)]
        let cur = u
        while (cur !== v) {
          const [p, step] = parent.get(cur) as [number, TraceStep]
          steps.push(step)
          cur = p
        }
        return steps.reverse()
      }
      if (!parent.has(w)) {
        parent.set(w, [u, label(u, w)])
        queue.push(w)
      }
    }
  }
  return []
}

// ---------------------------------------------------------------------------------------------
// Receipt

export function receiptOf(result: PropertyCheckResult): PropertyReceipt {
  return {
    schema: 1,
    model: result.model,
    ok: result.ok,
    code: result.code,
    target_files: result.target_files,
    assurance_level: result.assurance_level,
    states_visited: result.states_visited,
    transitions_checked: result.transitions_checked,
    refusals_checked: result.refusals_checked,
    liveness_verdict: result.liveness_verdict,
    truncated: result.truncated,
    frontier_remaining: result.frontier_remaining,
    target_calls: result.target_calls,
  }
}

export function formatPropertyReceipt(result: PropertyCheckResult): string {
  return `${PROPERTY_RECEIPT_TAG} ${canonicalJson(receiptOf(result))}`
}

const RECEIPT_KEYS = Object.keys(receiptOf(emptyResult(''))).sort().join(',')
const COUNT = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0

function validReceipt(value: unknown): value is PropertyReceipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const r = value as Record<string, unknown>
  if (Object.keys(r).sort().join(',') !== RECEIPT_KEYS) return false
  if (r.schema !== 1 || typeof r.model !== 'string' || typeof r.ok !== 'boolean' || typeof r.truncated !== 'boolean') return false
  if (r.ok ? r.code !== null : typeof r.code !== 'string' || r.code === '') return false
  if (!Array.isArray(r.target_files) || !r.target_files.every(f => typeof f === 'string')) return false
  if (r.assurance_level !== 'exhaustive' && r.assurance_level !== 'bounded') return false
  if (!['proved', 'violated', 'undecided_on_bounded', 'none'].includes(r.liveness_verdict as string)) return false
  if (![r.states_visited, r.transitions_checked, r.refusals_checked, r.frontier_remaining].every(COUNT)) return false
  if (typeof r.target_calls !== 'object' || r.target_calls === null || Array.isArray(r.target_calls) || !Object.values(r.target_calls).every(COUNT)) return false
  if (r.ok) {
    // A passing receipt must be internally consistent: real calls made, level matching truncation.
    if (Object.values(r.target_calls as Record<string, number>).reduce((a, b) => a + b, 0) === 0 || r.target_files.length === 0) return false
    if (r.assurance_level !== (r.truncated ? 'bounded' : 'exhaustive')) return false
    if (r.liveness_verdict === 'violated') return false
  }
  return true
}

/** Every well-formed, canonical receipt line in `text` (anywhere on a line); malformed ones are ignored. */
export function parsePropertyReceipts(text: string): PropertyReceipt[] {
  const out: PropertyReceipt[] = []
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf(`${PROPERTY_RECEIPT_TAG} `)
    if (at === -1) continue
    const json = line.slice(at + PROPERTY_RECEIPT_TAG.length + 1).trim()
    try {
      const value: unknown = JSON.parse(json)
      if (validReceipt(value) && canonicalJson(value) === json) out.push(value)
    } catch {
      // malformed: ignored
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// CLI

export const PROPERTY_CHECK_USAGE =
  'usage: node dist/property-check.mjs --model <path.mjs> [--repo <worktreeOrRoot>] [--max-states 5000] [--max-depth 30] [--require-liveness] [--json]'

export function parsePropertyArgs(argv: readonly string[]): PropertyCheckOptions & { json: boolean } {
  const out: PropertyCheckOptions & { json: boolean } = { modelPath: '', json: false }
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) throw new CswarmError('USAGE', `${flag} needs a value`)
    return v
  }
  const int = (text: string, flag: string): number => {
    if (!/^\d+$/.test(text)) throw new CswarmError('USAGE', `${flag} must be a non-negative integer`)
    return Number(text)
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    switch (arg) {
      case '--model':
        out.modelPath = value(i++, arg)
        break
      case '--repo':
        out.repo = value(i++, arg)
        break
      case '--max-states':
        out.maxStates = int(value(i++, arg), arg)
        break
      case '--max-depth':
        out.maxDepth = int(value(i++, arg), arg)
        break
      case '--require-liveness':
        out.requireLiveness = true
        break
      case '--json':
        out.json = true
        break
      default:
        throw new CswarmError('USAGE', `unknown argument ${arg}`)
    }
  }
  if (out.modelPath === '') throw new CswarmError('USAGE', '--model is required')
  return out
}

function formatStep(s: TraceStep): string {
  return `${s.action}(${s.input})`
}

/**
 * v0.1.16 default block model: the six questions every stateful block's model answers. Returns
 * the unanswered ones ([] when complete): `state` (initialStates), `transitions` (1+ actions),
 * `preconditions` (one per action), `postconditions` (1+ action postcondition, or a seam handoff),
 * `invariants` (1+), `liveness` (1+ goal).
 */
export const SIX_QUESTIONS = ['state', 'transitions', 'preconditions', 'postconditions', 'invariants', 'liveness'] as const
export function sixQuestionGaps(model: unknown): string[] {
  if (typeof model !== 'object' || model === null) return [...SIX_QUESTIONS]
  const m = model as Record<string, unknown>
  const keys = (value: unknown): string[] => (typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.keys(value) : [])
  const actions = keys(m.actions).map(name => (m.actions as Record<string, unknown>)[name] as Record<string, unknown> | undefined)
  const answered: Record<(typeof SIX_QUESTIONS)[number], boolean> = {
    state: Array.isArray(m.initialStates) ? m.initialStates.length > 0 : typeof m.initialStates === 'function',
    transitions: actions.length > 0,
    preconditions: actions.length > 0 && actions.every(action => typeof action?.precondition === 'function'),
    postconditions: actions.some(action => typeof action?.postcondition === 'function') || typeof (m.seam as Record<string, unknown> | undefined)?.handoffInvariant === 'function',
    invariants: keys(m.invariants).length > 0,
    liveness: keys(m.liveness).length > 0,
  }
  return SIX_QUESTIONS.filter(question => !answered[question])
}

/** `{"refund":2500}` -> `refund=2500`, `10000` -> `10000`, `null` -> ``: a trace input as a call argument. */
function callArgs(serialized: string): string {
  try {
    const value = JSON.parse(serialized) as unknown
    if (value === null || value === undefined) return ''
    if (Array.isArray(value)) return value.map(item => JSON.stringify(item)).join(', ')
    if (typeof value === 'object') return Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}=${JSON.stringify(item)}`).join(', ')
    return JSON.stringify(value)
  } catch {
    return serialized
  }
}

/**
 * v0.1.16: a failed check as one line with its shortest BFS counterexample (breadth-first, so no
 * shorter trace reaches the failure): `FAIL inv:conserves-cents · Steps: createEscrow(10000) ->
 * settleEscrow(refund=2500)`. Undefined for a passing result.
 */
export function formatCounterexampleLine(r: Pick<PropertyCheckResult, 'ok' | 'code' | 'message' | 'counterexample'>): string | undefined {
  if (r.ok || r.code === null) return undefined
  const named = (pattern: RegExp): string | undefined => pattern.exec(r.message)?.[1]
  const property =
    r.code === 'INVARIANT_VIOLATED'
      ? `inv:${named(/^invariant (\S+) is false/) ?? 'unknown'}`
      : r.code === 'POSTCONDITION_FAILED'
        ? `post:${named(/^postcondition of ([^(\s]+)\(/) ?? 'unknown'}`
        : r.code === 'SEAM_HANDOFF_VIOLATED'
          ? `seam:${named(/across ([^(\s]+)\(/) ?? 'handoff'}`
          : r.code === 'LIVENESS_DEAD_END_OR_TRAP_SCC'
            ? `live:${named(/^liveness (\S+)/) ?? 'unknown'}`
            : r.code
  const cx = r.counterexample
  if (cx === undefined) return `FAIL ${property} · ${clip(r.message, 200)}`
  const steps = cx.trace.map(step => `${step.action}(${callArgs(step.input)})`)
  const cycle = cx.cycle === undefined ? '' : ` -> loop: ${cx.cycle.map(step => `${step.action}(${callArgs(step.input)})`).join(' -> ')}`
  return `FAIL ${property} · Steps: ${steps.length === 0 ? '(initial state)' : steps.join(' -> ')}${cycle}${cx.dead_end === true ? ' -> dead end' : ''}`
}

export function formatPropertySummary(r: PropertyCheckResult): string {
  const lines = [
    `property-check ${r.ok ? 'PASS' : 'FAIL'} model=${r.model} assurance=${r.assurance_level} liveness=${r.liveness_verdict}`,
    `  states=${r.states_visited} transitions=${r.transitions_checked} refusals=${r.refusals_checked} depth=${r.max_depth_reached} truncated=${r.truncated} frontier=${r.frontier_remaining}`,
    `  target calls: ${Object.entries(r.target_calls).map(([k, v]) => `${k}=${v}`).join(' ') || '(none bound)'}`,
  ]
  if (!r.ok) {
    lines.push(`  ${r.code}: ${r.message}`)
    const cx = r.counterexample
    if (cx !== undefined) {
      lines.push(`  counterexample from ${cx.initial}:`)
      cx.trace.forEach((s, i) => lines.push(`    ${i + 1}. ${formatStep(s)}`))
      lines.push(`    => ${cx.state}`)
      if (cx.cycle !== undefined) lines.push(`    cycle: ${cx.cycle.map(formatStep).join(' -> ')}`)
      if (cx.dead_end === true) lines.push('    dead end: no enabled transition')
    }
  }
  return lines.join('\n')
}

/** Exit 0 when ok, 1 when the check failed, 2 on a usage error. Always prints the receipt line for a run. */
export async function main(argv: readonly string[]): Promise<number> {
  let options: PropertyCheckOptions & { json: boolean }
  let result: PropertyCheckResult
  try {
    options = parsePropertyArgs(argv)
    result = await checkPropertyModel(options)
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: { code: error instanceof CswarmError ? error.code : 'ERROR', message: messageOf(error) } })}\n`)
    process.stderr.write(`${PROPERTY_CHECK_USAGE}\n`)
    return error instanceof CswarmError && error.code === 'USAGE' ? 2 : 1
  }
  process.stdout.write(`${formatPropertyReceipt(result)}\n`)
  process.stdout.write(`${options.json ? JSON.stringify(result) : formatPropertySummary(result)}\n`)
  return result.ok ? 0 : 1
}

if (isEntryPoint(import.meta.url, ['property-check'])) {
  process.exitCode = await main(process.argv.slice(2))
}
