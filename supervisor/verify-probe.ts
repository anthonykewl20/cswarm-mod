// v0.1.16 polyglot audit: the $0 baseline dry run. A planner-written verify_cmd that cannot run at
// all (TS5112 from `tsc file.ts` next to a tsconfig, an unknown option, a missing runner, a
// Composer bootstrap fatal) used to surface only after a worker spent its turns on it. plan_waves
// now runs each new verify_cmd once on the clean `_staging` tree (10 s cap, the worktree PATH) and
// refuses the plan with PLAN_VERIFY_CMD_BROKEN_ON_BASE and the exact output line. An honest red
// test (bugfix repos start red) passes; a timeout proves nothing and passes.
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { auditTaskPacket, classifyBaselineProbe } from '../shared/task-audit'
import type { BaselineProbeVerdict, VerifyCmdEnv } from '../shared/task-audit'
import { runDeterministicCommand } from './deterministic-runner'

export const PLAN_VERIFY_CMD_BROKEN_ON_BASE = 'PLAN_VERIFY_CMD_BROKEN_ON_BASE'
/** The dry run's cap: long suites are inconclusive, never refused. */
export const VERIFY_PROBE_TIMEOUT_MS = 10_000

export type VerifyProbeResult = { verdict: BaselineProbeVerdict; exitCode: number; durationMs: number; evidence?: string }
/** One mission's probe results by `cwd \0 cmd`: each command runs at most once per mission. */
export type VerifyProbeCache = Map<string, VerifyProbeResult>

export type VerifyProbeOptions = {
  /** The clean tree to run in: `.swarm/wt/_staging`. */
  cwd: string
  cache: VerifyProbeCache
  logDir: string
  prependPath?: readonly string[]
  timeoutMs?: number
  signal?: AbortSignal
  /** Static lint facts: a command the lints already refuse is never run (no npx download). */
  env?: VerifyCmdEnv
  /** Called after each run: restores the clean tree (a probe must leave no file behind). */
  afterRun?: () => void
}

export type VerifyProbeIssue = { code: typeof PLAN_VERIFY_CMD_BROKEN_ON_BASE; message: string; task_id: string }

function cacheKey(cwd: string, cmd: string): string {
  return `${cwd}\0${cmd}`
}

/** The probe's recorded duration for a command, for the adaptive mutant cap; undefined if never run green. */
export function probedDurationMs(cache: VerifyProbeCache, cwd: string, cmd: string): number | undefined {
  const hit = cache.get(cacheKey(cwd, cmd))
  return hit?.verdict === 'ok' ? hit.durationMs : undefined
}

/**
 * Dry-runs every distinct verify_cmd of `tasks` not probed before (deduplicated, in order) and
 * returns one issue per task whose command is broken on the base. Tasks the static audit refuses
 * are skipped: their own issue reports them, and nothing they name is ever executed. A task whose
 * command names a file it creates (an edit target absent from the base) is excused only when the
 * failure is about that file: a missing runner module or binary (vitest.mjs, phpunit) is never
 * excused by a missing test file.
 */
/**
 * True unless the broken run's evidence names something other than the created file: a silent
 * exit (no output, evidence `exit N`) or a line naming the file's basename is its absence; a line
 * naming a missing runner module or binary is not.
 */
function namesCreatedFile(evidence: string | undefined, path: string): boolean {
  if (evidence === undefined || /^exit \d+$/.test(evidence)) return true
  const base = path.split('/').pop() ?? path
  return base !== '' && evidence.includes(base)
}

export async function probeVerifyCommands(tasks: readonly unknown[], options: VerifyProbeOptions): Promise<VerifyProbeIssue[]> {
  const byCmd = new Map<string, string[]>()
  const creates = new Map<string, string[]>()
  for (const item of tasks) {
    if (typeof item !== 'object' || item === null) continue
    const task = item as { task_id?: unknown; verify_cmd?: unknown; contract?: unknown; edit_targets?: unknown }
    if (typeof task.task_id !== 'string' || typeof task.verify_cmd !== 'string' || task.verify_cmd.trim() === '') continue
    if (auditTaskPacket({ task_id: task.task_id, contract: typeof task.contract === 'string' ? task.contract : '', verify_cmd: task.verify_cmd }, options.env).length > 0) continue
    byCmd.set(task.verify_cmd, [...(byCmd.get(task.verify_cmd) ?? []), task.task_id])
    // Files the task creates: a command that runs one of them cannot run before the worker writes it.
    const targets = Array.isArray(task.edit_targets) ? task.edit_targets.filter((path): path is string => typeof path === 'string') : []
    creates.set(task.task_id, targets.filter(path => !existsSync(join(options.cwd, path))))
  }
  const issues: VerifyProbeIssue[] = []
  for (const [cmd, ids] of byCmd) {
    const key = cacheKey(options.cwd, cmd)
    let result = options.cache.get(key)
    if (result === undefined) {
      const logPath = join(options.logDir, `verify-probe-${createHash('sha256').update(key).digest('hex').slice(0, 12)}.log`)
      const run = await runDeterministicCommand({
        cmd,
        cwd: options.cwd,
        logPath,
        timeoutMs: options.timeoutMs ?? VERIFY_PROBE_TIMEOUT_MS,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.prependPath === undefined ? {} : { prependPath: options.prependPath }),
      })
      try {
        options.afterRun?.()
      } catch {
        // Best effort: the gate's own checks still see a dirty tree.
      }
      if (run.aborted) continue
      let output = run.excerpt
      try {
        output = readFileSync(logPath, 'utf8').slice(0, 512 * 1024)
      } catch {
        // The excerpt stands in.
      }
      const verdict = classifyBaselineProbe({ exitCode: run.exitCode, timedOut: run.timedOut, output })
      result = { verdict: verdict.verdict, exitCode: run.exitCode, durationMs: run.durationMs, ...(verdict.evidence === undefined ? {} : { evidence: verdict.evidence }) }
      options.cache.set(key, result)
    }
    if (result.verdict !== 'broken') continue
    for (const id of ids) {
      if ((creates.get(id) ?? []).some(path => cmd.includes(path) && namesCreatedFile(result.evidence, path))) continue
      issues.push({
        code: PLAN_VERIFY_CMD_BROKEN_ON_BASE,
        task_id: id,
        message: `task ${id}: verify_cmd \`${cmd}\` cannot run on the clean base (exit ${result.exitCode}): ${result.evidence ?? 'no output'}. Use the mission's probed verify commands (mission.verify) or fix the command; never invent single-file tsc or npx downloads`,
      })
    }
  }
  return issues
}
