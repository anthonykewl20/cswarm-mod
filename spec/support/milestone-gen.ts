// v0.2 E12.2 (#91) · a seeded synthetic milestone (design §3.13): the fixture for the release gate
// "a synthetic 100-ticket milestone with seeded faults completes at $0". From a seed it builds
//   - a ticket DAG: epics, tickets with a title, a body with acceptance checkboxes, deps (acyclic, on
//     earlier tickets only) and predicted files, with knobs for size, dep density and file overlap;
//   - a small ES-module package whose per-ticket tests fail at the base commit and pass once that
//     ticket's change (exact find/replace edits) is applied, and (depCoupling) its deps' changes too,
//     run with plain `node test/run.mjs <n>...`.
// `generateMilestone` is pure (no filesystem); `materializeMilestone` writes and commits the repo.
// Test support only: nothing here is wired into the engine. It imports neither vitest nor spec
// helpers, so a soak script can load it outside a test run.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type { TicketImport } from '../../supervisor/milestone/model'

/**
 * The generator's output version. Bump it whenever the golden pin in spec/revamp-milestone-gen.spec.ts
 * changes on purpose (any change to what a given seed produces); never update the pin without it.
 */
export const GENERATOR_VERSION = 1

export type MilestoneGenOptions = {
  /** The seed. A number is used as its decimal string: `1` and `'1'` give the same milestone. */
  seed: string | number
  /** Tickets in the milestone, epics not counted. Default 100. */
  tickets?: number
  /** Epics the tickets are split across, in contiguous runs. Default 5 (at most `tickets`). */
  epics?: number
  /** In [0, 1]: the chance of each of a ticket's up to MAX_DEPS dep draws. 0 gives no deps. Default 0.3. */
  depDensity?: number
  /** In [0, 1]: the chance a ticket also edits a shared module other tickets edit. 0 gives disjoint files. Default 0.2. */
  fileOverlap?: number
  /** A ticket's test also checks its deps' values, so it passes only once its deps' changes are in. Default true. */
  depCoupling?: boolean
  /** The first issue number; epics take the first numbers, tickets follow. Not drawn on: it only shifts numbers. Default 1001. */
  firstNumber?: number
}

export type ResolvedMilestoneGenOptions = Required<Omit<MilestoneGenOptions, 'seed'>> & { seed: string }

/** One exact edit: `find` occurs exactly once in `path` before the change. */
export type FileEdit = { path: string; find: string; replace: string }

export type GeneratedEpic = { number: number; title: string; tickets: number[] }

export type GeneratedTicket = {
  number: number
  title: string
  epic: number
  /** Earlier tickets this one waits on, ascending, each within DEP_WINDOW of it. */
  deps: number[]
  acceptance: string[]
  /** The issue body: a summary, the acceptance checkboxes, the expected files and the verify command. */
  body: string
  /** The files the change edits (sorted): what a planner should predict. */
  files: string[]
  /** The ticket's test module, which the change does not edit. */
  test: string
  /** Exits 0 only when the ticket's test passes. */
  verify_cmd: string
  /**
   * The change that makes the test pass (with its deps' changes, under depCoupling). It touches only
   * lines owned by this ticket, so changes compose in any order, and git merges two tickets' changes to
   * a shared module cleanly.
   */
  change: FileEdit[]
}

export type SyntheticMilestone = {
  options: ResolvedMilestoneGenOptions
  epics: GeneratedEpic[]
  tickets: GeneratedTicket[]
  /** The base repo, path -> content. */
  files: Record<string, string>
}

/** The most deps a ticket draws (each with probability depDensity). */
export const MAX_DEPS = 3
/** Deps are drawn among this many tickets just before a ticket, so the DAG stays deep rather than flat. */
export const DEP_WINDOW = 12
/** One shared module per this many tickets (at least one). */
export const TICKETS_PER_SHARED_MODULE = 10
export const RUNNER_PATH = 'test/run.mjs'

const VERBS = ['Add', 'Fix', 'Wire', 'Cache', 'Validate', 'Expose', 'Harden', 'Rename', 'Split', 'Trace']
const NOUNS = ['parser', 'scheduler', 'ledger', 'router', 'exporter', 'index', 'session', 'quota', 'digest', 'gateway']
const QUALIFIERS = ['for empty input', 'under retry', 'on resume', 'per tenant', 'behind a flag', 'at startup', 'in batch mode', 'for large files']
const AREAS = ['Storage', 'Scheduling', 'Telemetry', 'Auth', 'Import', 'Export', 'Search', 'Billing']

/** A deterministic stream of floats in [0, 1) from the seed (mulberry32 over a sha256 of it). */
function rngOf(seed: string): () => number {
  let state = createHash('sha256').update(`milestone-gen:${seed}`).digest().readUInt32LE(0)
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pick<T>(rand: () => number, list: readonly T[]): T {
  return list[Math.floor(rand() * list.length)] as T
}

function fraction(name: string, value: number): number {
  if (!(value >= 0 && value <= 1)) throw new RangeError(`${name} must be in [0, 1], got ${value}`)
  return value
}

function count(name: string, value: number, min: number): number {
  if (!Number.isSafeInteger(value) || value < min) throw new RangeError(`${name} must be an integer >= ${min}, got ${value}`)
  return value
}

export function resolveOptions(options: MilestoneGenOptions): ResolvedMilestoneGenOptions {
  const tickets = count('tickets', options.tickets ?? 100, 1)
  return {
    seed: String(options.seed),
    tickets,
    epics: Math.min(count('epics', options.epics ?? 5, 1), tickets),
    depDensity: fraction('depDensity', options.depDensity ?? 0.3),
    fileOverlap: fraction('fileOverlap', options.fileOverlap ?? 0.2),
    depCoupling: options.depCoupling ?? true,
    firstNumber: count('firstNumber', options.firstNumber ?? 1001, 1),
  }
}

/** What the random stream is seeded from: the knobs that shape the draws, never firstNumber. */
function streamSeed(options: ResolvedMilestoneGenOptions): string {
  return [options.seed, options.tickets, options.epics, options.depDensity, options.fileOverlap, options.depCoupling].join('|')
}

const sourcePath = (epic: number, n: number) => `src/e${epic}/t${n}.mjs`
const testPath = (n: number) => `test/t${n}.test.mjs`
const sharedPath = (k: number) => `src/shared/s${k}.mjs`
const ownLine = (n: number, value: number) => `export function value_t${n}() {\n  return ${value}\n}\n`
const sharedLine = (n: number, state: 'todo' | 'done') => `export const t${n} = '${state}'`

const RUNNER = `// Runs the named tickets' tests in one process: node test/run.mjs <n>...
// Prints {"<n>":"pass"|"fail"} and exits 1 when any test fails.
const results = {}
for (const n of process.argv.slice(2)) {
  try {
    const mod = await import(\`./t\${n}.test.mjs\`)
    mod.default()
    results[n] = 'pass'
  } catch {
    results[n] = 'fail'
  }
}
process.stdout.write(JSON.stringify(results) + '\\n')
process.exitCode = Object.values(results).every(result => result === 'pass') ? 0 : 1
`

/** Builds the milestone from the seed alone: the same options give the same DAG and the same files. */
export function generateMilestone(input: MilestoneGenOptions): SyntheticMilestone {
  const options = resolveOptions(input)
  const rand = rngOf(streamSeed(options))
  const sharedModules = Math.max(1, Math.ceil(options.tickets / TICKETS_PER_SHARED_MODULE))
  const sharedLines: string[][] = Array.from({ length: sharedModules }, () => [])

  const epics: GeneratedEpic[] = Array.from({ length: options.epics }, (_, e) => ({
    number: options.firstNumber + e,
    title: `[E${e + 1}] ${pick(rand, AREAS)} ${pick(rand, NOUNS)} track`,
    tickets: [],
  }))

  const files: Record<string, string> = {}
  const tickets: GeneratedTicket[] = []
  const expectedOf = new Map<number, { epic: number; value: number }>()
  const firstTicket = options.firstNumber + options.epics
  for (let k = 0; k < options.tickets; k += 1) {
    const number = firstTicket + k
    const epic = epics[Math.floor((k * options.epics) / options.tickets)] as GeneratedEpic
    epic.tickets.push(number)

    const deps = new Set<number>()
    const window = Math.min(k, DEP_WINDOW)
    for (let d = 0; d < MAX_DEPS; d += 1) {
      const draw = rand()
      const offset = 1 + Math.floor(rand() * Math.max(window, 1))
      if (window > 0 && draw < options.depDensity) deps.add(number - offset)
    }
    const sortedDeps = [...deps].sort((a, b) => a - b)

    const expected = 1 + Math.floor(rand() * 998)
    expectedOf.set(number, { epic: epic.number, value: expected })
    const own = sourcePath(epic.number, number)
    files[own] = `// ${number}: the fix returns the expected value.\n${ownLine(number, 0)}`
    const change: FileEdit[] = [{ path: own, find: ownLine(number, 0), replace: ownLine(number, expected) }]
    const imports = [`import { value_t${number} } from '../${own}'`]
    const asserts = [`  assert.equal(value_t${number}(), ${expected})`]

    const overlapDraw = rand()
    const sharedIndex = Math.floor(rand() * sharedModules)
    if (overlapDraw < options.fileOverlap) {
      const shared = sharedPath(sharedIndex)
      ;(sharedLines[sharedIndex] as string[]).push(sharedLine(number, 'todo'))
      change.push({ path: shared, find: `${sharedLine(number, 'todo')}\n`, replace: `${sharedLine(number, 'done')}\n` })
      imports.push(`import { t${number} } from '../${shared}'`)
      asserts.push(`  assert.equal(t${number}, 'done')`)
    }
    if (options.depCoupling) {
      for (const dep of sortedDeps) {
        const of = expectedOf.get(dep) as { epic: number; value: number }
        imports.push(`import { value_t${dep} } from '../${sourcePath(of.epic, dep)}'`)
        asserts.push(`  assert.equal(value_t${dep}(), ${of.value})`)
      }
    }

    const test = testPath(number)
    files[test] = `import assert from 'node:assert/strict'\n${imports.join('\n')}\n\nexport default function check() {\n${asserts.join('\n')}\n}\n`

    const noun = pick(rand, NOUNS)
    const title = `${pick(rand, VERBS)} ${noun} ${pick(rand, QUALIFIERS)} (t${number})`
    const predicted = change.map(edit => edit.path).sort()
    const verify = `node ${RUNNER_PATH} ${number}`
    const acceptance = [`value_t${number}() returns ${expected}`, ...change.slice(1).map(() => `t${number} is marked done`), `${verify} exits 0`]
    const body = [
      `Part of #${epic.number}.`,
      '',
      `The ${noun} needs its t${number} behaviour.`,
      '',
      '### Acceptance criteria',
      ...acceptance.map(item => `- [ ] ${item}`),
      '',
      `Expected files: ${predicted.map(path => `\`${path}\``).join(', ')}`,
      `Blocked by: ${sortedDeps.length === 0 ? 'nothing' : sortedDeps.map(dep => `#${dep}`).join(', ')}`,
      '',
    ].join('\n')

    tickets.push({ number, title, epic: epic.number, deps: sortedDeps, acceptance, body, files: predicted, test, verify_cmd: verify, change })
  }

  sharedLines.forEach((lines, k) => {
    // A spacer line between owned lines: two tickets' edits on parallel branches merge without conflict.
    files[sharedPath(k)] = `// Shared by several tickets: each owns one line.\n${lines.map(line => `${line}\n//\n`).join('')}export const shared_${k} = true\n`
  })
  files['README.md'] = '# synthetic milestone fixture\n'
  files['package.json'] = `${JSON.stringify({ name: `synthetic-${createHash('sha256').update(options.seed).digest('hex').slice(0, 8)}`, private: true, type: 'module' }, null, 2)}\n`
  files[RUNNER_PATH] = RUNNER

  const sorted: Record<string, string> = {}
  for (const path of Object.keys(files).sort()) sorted[path] = files[path] as string
  return { options, epics, tickets, files: sorted }
}

/** The tickets whose changes `number` needs for its test to pass: itself and its deps, transitively (ascending). */
export function depClosure(milestone: Pick<SyntheticMilestone, 'tickets'>, number: number): number[] {
  const byNumber = new Map(milestone.tickets.map(ticket => [ticket.number, ticket]))
  const seen = new Set<number>()
  const visit = (n: number) => {
    if (seen.has(n)) return
    seen.add(n)
    for (const dep of byNumber.get(n)?.deps ?? []) visit(dep)
  }
  visit(number)
  return [...seen].sort((a, b) => a - b)
}

/** Problems with the DAG (empty when valid): unknown or self deps, cycles. */
export function dagProblems(tickets: readonly Pick<GeneratedTicket, 'number' | 'deps'>[]): string[] {
  const problems: string[] = []
  const known = new Map(tickets.map(ticket => [ticket.number, ticket]))
  for (const ticket of tickets) {
    for (const dep of ticket.deps) {
      if (dep === ticket.number) problems.push(`self:${ticket.number}`)
      else if (!known.has(dep)) problems.push(`unknown:${ticket.number}->${dep}`)
    }
  }
  // Kahn over each ticket's distinct known deps: whatever is left unsorted sits on a cycle.
  const edges = new Map(tickets.map(ticket => [ticket.number, new Set(ticket.deps.filter(dep => known.has(dep) && dep !== ticket.number))]))
  const indegree = new Map([...edges].map(([number, deps]) => [number, deps.size]))
  const ready = [...indegree].filter(([, degree]) => degree === 0).map(([number]) => number)
  let sorted = 0
  while (ready.length > 0) {
    const done = ready.pop() as number
    sorted += 1
    for (const [number, deps] of edges) {
      if (!deps.has(done)) continue
      const left = (indegree.get(number) as number) - 1
      indegree.set(number, left)
      if (left === 0) ready.push(number)
    }
  }
  if (sorted < tickets.length) problems.push(`cycle:${tickets.length - sorted}`)
  return problems
}

/** A content digest of a file map: sorted paths and bytes, nothing else. */
export function filesDigest(files: Record<string, string>): string {
  const hash = createHash('sha256')
  for (const path of Object.keys(files).sort()) hash.update(`${path}\0${files[path]}\0`)
  return hash.digest('hex')
}

/** A digest of the DAG: epics and tickets, as JSON. */
export function dagDigest(milestone: Pick<SyntheticMilestone, 'epics' | 'tickets'>): string {
  return createHash('sha256').update(JSON.stringify({ epics: milestone.epics, tickets: milestone.tickets })).digest('hex')
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'synthetic',
  GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'synthetic',
  GIT_COMMITTER_EMAIL: 'synthetic@example.invalid',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
}

/** Runs git in `root` with a fixed identity and dates, so the same content gives the same commit ids. */
export function gitIn(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, ...GIT_ENV } }).trim()
}

export type MaterializedMilestone = {
  root: string
  /** The base commit: the same milestone gives the same id (fixed identity and dates). */
  head: string
  tree: string
  /** Removes the repo when this call made its directory; a caller-given `root` is left in place. */
  cleanup(): void
}

/** Writes the base repo into `root` (default: a fresh temp dir), as a git repo on branch main, and commits it. */
export function materializeMilestone(milestone: SyntheticMilestone, root?: string): MaterializedMilestone {
  const dir = root ?? mkdtempSync(join(tmpdir(), 'cswarm-milestone-'))
  mkdirSync(dir, { recursive: true })
  gitIn(dir, 'init', '-q', '-b', 'main')
  for (const [path, content] of Object.entries(milestone.files)) {
    const abs = join(dir, path)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  gitIn(dir, 'add', '-A')
  gitIn(dir, 'commit', '-q', '-m', `synthetic milestone ${milestone.options.seed} (generator v${GENERATOR_VERSION})`)
  return {
    root: dir,
    head: gitIn(dir, 'rev-parse', 'HEAD'),
    tree: gitIn(dir, 'rev-parse', 'HEAD^{tree}'),
    cleanup: () => {
      if (root === undefined) rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** Applies a ticket's change in a checkout; throws when an edit's `find` is not there exactly once. */
export function applyTicketChange(root: string, ticket: Pick<GeneratedTicket, 'number' | 'change'>): void {
  for (const edit of ticket.change) {
    const abs = join(root, edit.path)
    const text = readFileSync(abs, 'utf8')
    const at = text.indexOf(edit.find)
    if (at < 0 || text.indexOf(edit.find, at + 1) >= 0) throw new Error(`ticket ${ticket.number}: ${edit.path} does not hold its edit exactly once`)
    writeFileSync(abs, text.slice(0, at) + edit.replace + text.slice(at + edit.find.length))
  }
}

const issueUrl = (number: number) => `https://github.invalid/synthetic/issues/${number}`

/** An epic as the milestone ledger imports it (TICKET_IMPORTED), before its tickets: it has no ancestor. */
export function toEpicImport(epic: GeneratedEpic, bodyPath: string): TicketImport {
  return { number: epic.number, title: epic.title, url: issueUrl(epic.number), body_path: bodyPath, acceptance: [], deps: [], parent: null, epic: null }
}

/** A ticket as the milestone ledger imports it (TICKET_IMPORTED), after its epic: parent and epic are that epic. */
export function toTicketImport(ticket: GeneratedTicket, bodyPath: string): TicketImport {
  return {
    number: ticket.number,
    title: ticket.title,
    url: issueUrl(ticket.number),
    body_path: bodyPath,
    acceptance: [...ticket.acceptance],
    deps: [...ticket.deps],
    parent: ticket.epic,
    epic: ticket.epic,
  }
}
