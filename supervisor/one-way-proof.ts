// v0.1.16 audit fix P0-3: what proves a one-way door, by the file types the task changed.
//
// A logic module (JS/TS and the other languages the micro-mutator mutates) is proven by a passing
// block / seam verify model row pinning a changed file (exhaustive, or bounded with every sampled
// changed-line mutant killed), or by its runnable PR-* suites plus >= 1 changed-line mutant tested
// and 100% killed, with 0 waivers (micro_mutation tolerated under a model only). A config-only task
// (package.json, *.sql, yml / yaml, Dockerfile*, *.sh, …) has no mutable operator, so micro_mutation
// can never apply to it: its waiver does not count, and the task is proven by the workflow audit,
// agent-lint and its PR-* commands instead. Pure: the engine gathers the facts.

import { MUTABLE_CODE_EXTS } from './mutation-gate'

export type OneWayKind = 'logic' | 'config'
export type OneWayWaiver = { gate: string; reason: string }
export type OneWayMutants = { killed: number; tested: number }
/** A passing block / seam row pinning a changed file: its tier and its own `verify mutate` tally. */
export type OneWayModel = { id: string; tier: string; mutants: OneWayMutants | undefined }
export type OneWayProofRun = { id: string; cmd: string; exitCode: number }
export type OneWayLint = { code: string; file: string; line?: number }
export type OneWayVerdict = { ok: true } | { ok: false; code: 'ONE_WAY_DOOR_WAIVER_REFUSED' | 'ONE_WAY_DOOR_UNPROVEN'; detail: string }

const extOf = (path: string): string => {
  const base = path.split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase()
}

/** A logic module: a source file the micro-mutator can mutate (`.js`, `.ts`, `.mjs`, `.cjs`, … but never `.d.ts`). */
export function isLogicModulePath(path: string): boolean {
  return MUTABLE_CODE_EXTS.has(extOf(path)) && !/\.d\.[cm]?ts$/.test(path)
}

/** 'logic' when any changed non-test file is a logic module, else 'config'. */
export function oneWayKindOf(changed: readonly string[]): OneWayKind {
  return changed.some(isLogicModulePath) ? 'logic' : 'config'
}

/** Every sampled mutant killed, and at least one tested. */
const allKilled = (m: OneWayMutants | undefined): boolean => m !== undefined && m.tested >= 1 && m.killed === m.tested

/** Does a passing model row prove the logic change (exhaustive, or bounded with 100% of sampled mutants killed)? */
export function modelProves(model: OneWayModel | undefined, task: OneWayMutants): boolean {
  if (model === undefined) return false
  if (model.tier === 'exhaustive') return true
  return model.tier === 'bounded' && (allKilled(model.mutants) || allKilled(task))
}

/** The waivers a one-way door may not pass on. */
export function refusedOneWayWaivers(kind: OneWayKind, waivers: readonly OneWayWaiver[], modeled: boolean): OneWayWaiver[] {
  return waivers.filter(waiver => waiver.gate !== 'micro_mutation' || (kind === 'logic' && !modeled))
}

/** The ratio guidance a one-way door's mutant failure carries. */
export function oneWayMutantGuidance(mutants: OneWayMutants, logic: readonly string[]): string {
  const file = logic[0] === undefined ? '' : ` pinning ${logic[0]}${logic.length > 1 ? ` (+${logic.length - 1})` : ''}`
  return `one-way door: ${mutants.killed}/${mutants.tested} changed-line mutants killed; needs ${mutants.tested}/${mutants.tested} or a passing block/seam verify model row${file}`
}

/**
 * The verdict. `proofs` and `lint` are only read once the waivers clear (logic tasks under a model
 * never need them), so the engine may pass thunks for the PR-* runs.
 */
export async function judgeOneWayDoor(input: {
  changed: readonly string[]
  waivers: readonly OneWayWaiver[]
  model: OneWayModel | undefined
  mutants: OneWayMutants
  proofs: () => Promise<readonly OneWayProofRun[]>
  lint: () => readonly OneWayLint[]
}): Promise<OneWayVerdict> {
  const kind = oneWayKindOf(input.changed)
  const logic = input.changed.filter(isLogicModulePath)
  const modeled = kind === 'logic' && modelProves(input.model, input.mutants)
  const refused = refusedOneWayWaivers(kind, input.waivers, modeled)
  if (refused.length > 0) {
    const list = refused.map(waiver => `${waiver.gate} (${waiver.reason})`).join(', ')
    const how =
      kind === 'config'
        ? 'a config-only one-way door is proven by the workflow audit, agent-lint and its PR-* commands; only the micro_mutation waiver is inherent'
        : `JS logic ${logic.slice(0, 2).join(', ')}: add a passing block/seam verify model row pinning it (exhaustive, or bounded with every sampled mutant killed), or prove it with a test verify_cmd whose changed-line mutants are all killed (now ${input.mutants.killed}/${input.mutants.tested})`
    return { ok: false, code: 'ONE_WAY_DOOR_WAIVER_REFUSED', detail: `a one-way door task cannot pass on waived gates: ${list}; ${how}` }
  }
  if (modeled) return { ok: true }
  if (kind === 'config') {
    const lint = input.lint()
    if (lint.length > 0) {
      const where = lint.slice(0, 3).map(item => `${item.code} ${item.file}${item.line === undefined ? '' : `:${item.line}`}`).join(', ')
      return { ok: false, code: 'ONE_WAY_DOOR_UNPROVEN', detail: `config-only one-way door: agent-lint found ${lint.length} finding(s): ${where}; fix them` }
    }
  }
  const failed = (await input.proofs()).filter(run => run.exitCode !== 0)
  if (failed.length > 0) {
    const what = failed.slice(0, 3).map(run => `${run.id} \`${run.cmd}\` exited ${run.exitCode}`).join(', ')
    const label = kind === 'config' ? 'config-only one-way door' : `one-way door (JS logic ${logic[0] ?? ''})`
    return { ok: false, code: 'ONE_WAY_DOOR_UNPROVEN', detail: `${label}: ${what}; make every runnable PR-* command exit 0 on the task's bytes` }
  }
  if (kind === 'config' || allKilled(input.mutants)) return { ok: true }
  return { ok: false, code: 'ONE_WAY_DOOR_UNPROVEN', detail: oneWayMutantGuidance(input.mutants, logic) }
}
