// v0.2 E10.3 (#26) · the slice lint gate (design §3.8) on the gate interface. A task over a sliced
// monolith may change only lines inside its admitted edit_slices (base coordinates, the agent-lint
// pad and header lines allowed): each hunk outside them, up to 3 per file, is LINT_EDIT_OUTSIDE_SLICE,
// as in the engine's post-verify check. It runs with verification on or off. The worktree is only read.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { formatSliceRanges, hunksOutsideSlices } from '../../shared/edit-slices'
import type { EditSlices } from '../../shared/edit-slices'
import { git } from '../support'
import { fail, gateLine, pass } from './gate'
import type { Gate, GateTask } from './gate'

export const LINT_GATE_ID = 'lint'

export type LintFacts = {
  /** The task's admitted windows per monolith path; no entry: nothing is sliced. */
  editSlices?: EditSlices
  /** The worker's worktree: read, never written. */
  worktree: string
  /** The staging HEAD the worker forked from. */
  base: string
}

/** A file's text at `base`, or null when absent there. */
function baseText(worktree: string, base: string, path: string): string | null {
  const out = git(worktree, ['show', `${base}:${path}`])
  return out.status === 0 ? out.stdout.toString('utf8') : null
}

/** `file:a..b outside <ranges>` for each out-of-slice hunk (at most 3 a file), and the files they are in. */
export function sliceOutsideFindings(facts: LintFacts): { findings: string[]; files: string[] } {
  const findings: string[] = []
  const files: string[] = []
  for (const [path, slices] of Object.entries(facts.editSlices ?? {})) {
    const before = baseText(facts.worktree, facts.base, path)
    if (before === null) continue
    let after: string
    try {
      after = readFileSync(join(facts.worktree, ...path.split('/')), 'utf8')
    } catch {
      after = ''
    }
    const outside = hunksOutsideSlices(before, after, slices).slice(0, 3)
    if (outside.length > 0) files.push(path)
    for (const { span } of outside) findings.push(`${path}:${span[0]}..${span[1]} outside ${formatSliceRanges(slices)}`)
  }
  return { findings, files }
}

export function lintGate<T extends GateTask = GateTask>(): Gate<T, LintFacts> {
  return {
    id: LINT_GATE_ID,
    applies: (_task, facts) => Object.keys(facts.editSlices ?? {}).length > 0,
    run({ facts }) {
      const { findings, files } = sliceOutsideFindings(facts)
      if (findings.length > 0) return fail('LINT_EDIT_OUTSIDE_SLICE', gateLine(findings.join('; '), 400), files)
      return pass()
    },
  }
}
