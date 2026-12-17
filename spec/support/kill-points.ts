// v0.2 E12.4 (#93) · the crash-injection harness (design §3.13): a scripted milestone runs in a child
// supervisor that SIGKILLs itself at one journal boundary, then a fresh supervisor resumes it.
//
// A journal boundary is one record of the kernel's append-only event logs (kernel/log.ts: every
// `events.jsonl` under `.swarm/`, the board's BOARD_WRITE groups and executor facts included). Each
// record gives two kill points, the two sides of an intent/done pair:
//   - `before:<n>`: the n-th record is about to be written, so whatever the code did since the
//     record before it (a git merge, a worktree, a verify) happened but is not on the log;
//   - `after:<n>`: the n-th record is durable (written and fsynced), and nothing after it ran.
// The child hooks the `node:fs` calls the log writer makes (openSync, writeSync, fsyncSync) and
// sends itself SIGKILL from inside them: no handler, no finally block and no later write runs, as
// with a real kill. Supervisor code carries no hook of its own.
//
// The child is this module bundled by esbuild (`bundleKillChild`): `node <bundle> run <repo> <kill
// point> <trace file>` runs the milestone, appending one line per record it is about to write to the
// trace file (`<n> <log dir> <kind> <key>`), so an unkilled run (`none`) lists every boundary it
// crosses; `node <bundle> restart <repo>` is the fresh supervisor that picks a killed run up.
// Every agent is scripted (engine-fixtures ScriptedTransport): no model and no network.

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join, relative } from 'node:path'

import type { MissionPacket } from '../../shared/schemas'
import { boardExists, readBoard, stagingBranchOf } from '../../supervisor/board-store'
import type { AgentTransportRequest } from '../../supervisor/transport'
import { ScriptedTransport, anchorOf, cand, engineFor, missionOf, planVia } from '../engine-fixtures'
import type { Cand } from '../engine-fixtures'
import { offlineEnv } from '../helpers'
import type { TempRepo } from '../helpers'

// ---------------------------------------------------------------------------------------------
// The scripted milestone: two waves (T2 builds on T1), each worker writes its marker, review passes.

export const MILESTONE_FILES: Readonly<Record<string, string>> = {
  'src/a.js': 'export const a = 1\n',
  'src/b.js': 'export const b = 1\n',
}

export function milestoneTasks(): Cand[] {
  return [
    cand('T1', { edit_targets: ['src/a.js'], produces_proofs: ['PR-1'] }),
    cand('T2', { edit_targets: ['src/b.js'], depends_on: ['T1'], produces_proofs: ['PR-2'] }),
  ]
}

export function milestoneMission(): MissionPacket {
  return missionOf(
    anchorOf(
      ['OC-1'],
      [
        { id: 'PR-1', cmd: 'grep -q done src/a.js' },
        { id: 'PR-2', cmd: 'grep -q done src/b.js' },
      ],
    ),
  )
}

/** The agents of the milestone: the orchestrator plans both tasks; workers and reviewers keep the defaults. */
export function milestoneTransport(): ScriptedTransport {
  return new ScriptedTransport({ orchestrator: (req: AgentTransportRequest) => planVia(req, milestoneTasks()) })
}

// ---------------------------------------------------------------------------------------------
// Kill points

export type KillPoint = { side: 'before' | 'after'; n: number } | 'none'

export function parseKillPoint(text: string): KillPoint {
  if (text === 'none') return 'none'
  const match = /^(before|after):([1-9]\d*)$/.exec(text)
  if (match === null) throw new Error(`not a kill point: ${text}`)
  return { side: match[1] as 'before' | 'after', n: Number(match[2]) }
}

export function killPointText(point: KillPoint): string {
  return point === 'none' ? 'none' : `${point.side}:${point.n}`
}

/**
 * One record the child saw: its order, its log (relative to the repo), its kind and key, and for a
 * BOARD_WRITE that sets the board's plan_generation or status, the value it sets.
 */
export type Boundary = { n: number; log: string; kind: string; key: string; planGeneration?: number; status?: string }

export function readTrace(path: string): Boundary[] {
  if (!fs.existsSync(path)) return []
  return fs
    .readFileSync(path, 'utf8')
    .split('\n')
    .filter(line => line !== '')
    .map(line => {
      const [n, log, kind, key, ...sets] = line.split(' ') as [string, string, string, string, ...string[]]
      const boundary: Boundary = { n: Number(n), log, kind, key }
      for (const set of sets) {
        if (set.startsWith('plan_generation=')) boundary.planGeneration = Number(set.slice('plan_generation='.length))
        if (set.startsWith('status=')) boundary.status = set.slice('status='.length)
      }
      return boundary
    })
}

/**
 * Hooks the event-log writer's fs calls: every record appended to an `events.jsonl` under `root`
 * is traced, and the process SIGKILLs itself at `point`.
 */
export function installKillPoint(root: string, point: KillPoint, tracePath: string): void {
  const logs = new Map<number, string>()
  let seen = 0
  /** The fd whose record was written and awaits its fsync. */
  let pending: number | undefined
  const die = (): never => {
    process.kill(process.pid, 'SIGKILL')
    // SIGKILL to oneself is delivered before kill() returns; this is never reached.
    throw new Error('SIGKILL did not stop the process')
  }
  const { openSync, writeSync, fsyncSync, closeSync } = fs
  fs.openSync = ((path: fs.PathLike, ...rest: unknown[]) => {
    const fd = (openSync as (...args: unknown[]) => number)(path, ...rest)
    const text = String(path)
    if (basename(text) === 'events.jsonl' && text.startsWith(root)) logs.set(fd, relative(root, dirname(text)))
    return fd
  }) as typeof fs.openSync
  fs.closeSync = ((fd: number) => {
    logs.delete(fd)
    return closeSync(fd)
  }) as typeof fs.closeSync
  fs.writeSync = ((fd: number, buffer: unknown, ...rest: unknown[]) => {
    const log = logs.get(fd)
    if (log !== undefined && pending !== fd) {
      // A record's first write (writeAll loops on a short write: its later chunks are the same record).
      seen += 1
      // writeAll hands the whole record (one JSON line) to its first write; read it up to the newline.
      const [offset = 0, length] = rest as [number | undefined, number | undefined]
      const bytes = Buffer.from(buffer as Uint8Array)
      const text = bytes.subarray(offset, length === undefined ? undefined : offset + length).toString('utf8')
      const end = text.indexOf('\n')
      if (end < 0) throw new Error(`a record's first write is not a whole line in ${log}`)
      const record = JSON.parse(text.slice(0, end)) as { kind: string; key: string; data?: { ops?: unknown[] } }
      fs.appendFileSync(tracePath, `${seen} ${log} ${record.kind} ${record.key}${boardSetsOf(record)}\n`)
      if (point !== 'none' && point.side === 'before' && point.n === seen) die()
      pending = fd
    }
    return (writeSync as (...args: unknown[]) => number)(fd, buffer, ...rest)
  }) as typeof fs.writeSync
  fs.fsyncSync = ((fd: number) => {
    fsyncSync(fd)
    if (pending === fd) {
      pending = undefined
      if (point !== 'none' && point.side === 'after' && point.n === seen) die()
    }
  }) as typeof fs.fsyncSync
  // The log writer imports these by name (an ESM live binding): make them see the hooks.
  syncBuiltinESMExports()
}

/** ` plan_generation=<g>` and ` status=<s>` for what a BOARD_WRITE record sets of those two (an op `["set", [field], value]`). */
function boardSetsOf(record: { kind: string; data?: { ops?: unknown[] } }): string {
  if (record.kind !== 'BOARD_WRITE') return ''
  let sets = ''
  for (const op of record.data?.ops ?? []) {
    if (!Array.isArray(op) || op[0] !== 'set' || !Array.isArray(op[1]) || op[1].length !== 1) continue
    if (op[1][0] === 'plan_generation' && typeof op[2] === 'number') sets += ` plan_generation=${op[2]}`
    if (op[1][0] === 'status' && typeof op[2] === 'string') sets += ` status=${op[2]}`
  }
  return sets
}

/** What the second supervisor did with the board a killed one left. */
export type RestartKind = 'run' | 'resume' | 'finished'

/**
 * What a person does after the kill: no board yet (killed before its first record) runs the mission
 * again; any board is resumed (`cswarm resume`): one that already reached DONE is `finished` (its
 * start-up recovery releases what the killed run left, and the resume is refused), any other goes on.
 */
export function restartKindOf(root: string): RestartKind {
  if (!boardExists(root)) return 'run'
  return readBoard(root).status === 'DONE' ? 'finished' : 'resume'
}

/**
 * The child. `run <repo> <kill point> <trace>`: runs the milestone under the kill point.
 * `restart <repo>`: a fresh supervisor picks the repo up (restartKindOf). Each prints one JSON line
 * (`{ restart?, status }`, or `{ restart, status: 'REFUSED', code }` for a restart that throws) when
 * it lives to the end.
 */
export async function killChildMain(argv: readonly string[]): Promise<void> {
  const [mode, root] = argv as [string, string]
  const engine = engineFor({ root } as TempRepo, milestoneTransport(), [])
  if (mode === 'run') {
    installKillPoint(root, parseKillPoint(argv[2] as string), argv[3] as string)
    const result = await engine.runMission(milestoneMission())
    process.stdout.write(`${JSON.stringify({ status: result.status })}\n`)
    return
  }
  const restart = restartKindOf(root)
  try {
    const result = restart === 'run' ? await engine.runMission(milestoneMission()) : restart === 'resume' ? await engine.resume() : await resumeFinished(engine)
    process.stdout.write(`${JSON.stringify({ restart, status: result?.status ?? readBoard(root).status })}\n`)
  } catch (error) {
    // A refused restart: its code is the outcome (the stack goes to stderr).
    process.stdout.write(`${JSON.stringify({ restart, status: 'REFUSED', code: String((error as { code?: unknown }).code ?? 'ERROR') })}\n`)
    process.stderr.write(`${(error as Error).stack ?? String(error)}\n`)
    process.exitCode = 1
  }
}

/**
 * #228: `cswarm resume` on a finished board. Its start-up recovery releases what a run killed after
 * its DONE write left; the board itself is refused as finished (BOARD_NOT_RESUMABLE), the one answer
 * expected here.
 */
async function resumeFinished(engine: ReturnType<typeof engineFor>): Promise<undefined> {
  try {
    await engine.resume()
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'BOARD_NOT_RESUMABLE') throw error
    return undefined
  }
  throw new Error('a finished board was resumed')
}

/**
 * How a child ended: its exit code or signal, its last stdout line parsed (when it printed one), and
 * whether it hung past its deadline (then it and its process group were SIGKILLed).
 */
export type ChildExit = { code: number | null; signal: NodeJS.Signals | null; out?: { restart?: RestartKind; status: string; code?: string }; stderr: string; hung?: true }

/** A child (a whole scripted milestone) is given this long before it counts as hung. */
export const CHILD_DEADLINE_MS = 120_000

/**
 * Runs the bundled child to its end. It leads its own process group, so a child that outlives
 * `deadlineMs` is SIGKILLed with every git process it started, and the exit says `hung`.
 */
export function runKillChild(script: string, args: readonly string[], deadlineMs = CHILD_DEADLINE_MS): Promise<ChildExit> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: offlineEnv(), detached: true })
    let hung = false
    const timer = setTimeout(() => {
      hung = true
      try {
        process.kill(-(child.pid as number), 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }, deadlineMs)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => (stdout += String(chunk)))
    child.stderr.on('data', chunk => (stderr += String(chunk)))
    child.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      const last = stdout.trim().split('\n').at(-1) ?? ''
      let out: ChildExit['out']
      try {
        out = last === '' ? undefined : (JSON.parse(last) as ChildExit['out'])
      } catch {
        out = undefined
      }
      resolve({ code, signal, ...(out === undefined ? {} : { out }), stderr: stderr.slice(-4_000), ...(hung ? { hung: true as const } : {}) })
    })
  })
}

/** The state a run converges to: the deliverable branch's tree and history, the base, and every ticket. */
export type FinalState = {
  board: string
  tree: string
  /** swarm/<id>'s own line (first parents), newest first: a task merged twice shows here even when the tree does not. */
  history: string[]
  /** The base branch's tree: cswarm never writes to it. */
  base: string
  tasks: Record<string, string>
  waves: { phase: string; tasks: string[]; verdict?: string }[]
  /** Every local branch: a resume that leaks a task branch differs here. */
  branches: string[]
  /** Every git worktree (path relative to the repo, and its branch): a leaked worktree differs here. */
  worktrees: string[]
}

export function finalStateOf(root: string): FinalState {
  const git = (...args: string[]): string => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  const board = readBoard(root)
  const branch = stagingBranchOf(board.mission.mission_id)
  return {
    board: board.status,
    tree: git('rev-parse', `${branch}^{tree}`),
    history: git('log', '--first-parent', '--format=%s', branch).split('\n'),
    base: git('rev-parse', 'main^{tree}'),
    tasks: Object.fromEntries(Object.entries(board.tasks).map(([id, task]) => [id, task.status])),
    waves: board.waves.map(wave => ({ phase: wave.phase, tasks: [...wave.task_ids], ...(wave.review_verdict === undefined ? {} : { verdict: wave.review_verdict }) })),
    branches: git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(line => line !== ''),
    worktrees: worktreesOf(git('worktree', 'list', '--porcelain'), root),
  }
}

/** `git worktree list --porcelain` as `<path relative to root> <branch or detached>` lines (head shas differ per repo). */
function worktreesOf(porcelain: string, root: string): string[] {
  const realOf = (path: string): string => (fs.existsSync(path) ? fs.realpathSync(path) : path)
  const real = realOf(root)
  return porcelain
    .split('\n\n')
    .filter(block => block.trim() !== '')
    .map(block => {
      const lines = block.split('\n')
      const path = (lines.find(line => line.startsWith('worktree ')) ?? '').slice('worktree '.length)
      const branch = lines.find(line => line.startsWith('branch '))?.slice('branch '.length) ?? 'detached'
      return `${relative(real, realOf(path)) || '.'} ${branch}`
    })
    .sort()
}

// ---------------------------------------------------------------------------------------------
// The parent side: bundle the child once, run it, and read what a run leaves.

/**
 * Bundles the child under `dir`; returns the script path. vitest is stubbed: the child never asserts.
 * The bundle sits at `<dir>/dist/`, beside links to the plugin's own entries, so the paths the
 * supervisor derives from its module (`<bundle>/..`: the budget policy, templates) resolve as in dist/.
 */
export async function bundleKillChild(dir: string, pluginRoot: string): Promise<string> {
  const { build } = await import('esbuild')
  for (const entry of fs.readdirSync(pluginRoot)) {
    if (entry !== 'dist' && entry !== '.git') fs.symlinkSync(join(pluginRoot, entry), join(dir, entry))
  }
  const outfile = join(dir, 'dist', 'kill-child.mjs')
  await build({
    stdin: {
      contents: `import { killChildMain } from './spec/support/kill-points'\nawait killChildMain(process.argv.slice(2))\n`,
      resolveDir: pluginRoot,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['@anthropic-ai/claude-agent-sdk', 'esbuild'],
    // engine-fixtures' helpers import vitest's `expect`, which only works inside a test run.
    plugins: [
      {
        name: 'no-vitest',
        setup(b) {
          b.onResolve({ filter: /^vitest$/ }, () => ({ path: 'vitest', namespace: 'no-vitest' }))
          b.onLoad({ filter: /.*/, namespace: 'no-vitest' }, () => ({ contents: 'export const expect = () => { throw new Error("no vitest in the kill child") }', loader: 'js' }))
        },
      },
    ],
    // Bundled CommonJS dependencies (zod's helpers) may call require().
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    logLevel: 'silent',
  })
  return outfile
}
