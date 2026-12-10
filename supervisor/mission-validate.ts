// Mission validation against the live repository: the proposal gate, the anchor hash recomputed,
// and every scope path checked on disk (inside the repo, outside .swarm/ and .git/, symlinks
// resolved). Shared by `supervisor-cli validate-mission` and the swarm engine's Mode A start.
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

import { canonicalJson, normalizeRepoPath } from '../shared/canonical'
import { missionInputOf } from '../shared/flat-mission'
import { anchorHashPreimage, briefSaysNoVerification, validateMissionForProposal, validateOutcomeAnchor } from '../shared/schemas'
import type { MissionPacket } from '../shared/schemas'
import { resolveBaseBranch } from './board-store'
import { errnoOf, messageOf, resolveCommit, resolveRepoRoot, sha256Hex } from './support'

export type MissionValidation = {
  ok: boolean
  mission_hash?: string
  anchor_hash?: string
  base_branch?: string
  base_commit?: string
  errors?: string[]
}

/** True when something (a file, a directory, a symlink, even a dangling one) sits at `abs`. */
function entryExists(abs: string): boolean {
  try {
    lstatSync(abs)
    return true
  } catch (error) {
    if (errnoOf(error) === 'ENOENT' || errnoOf(error) === 'ENOTDIR') return false
    throw error
  }
}

function escapes(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith(sep)
}

/**
 * Each scope path: canonical, not .swarm/, and either an existing entry inside the repository
 * (symlinks resolved), or a path the mission will create, whose nearest existing ancestor is a real
 * directory inside the repository: `src/new-module/index.ts` is fine when `src/` exists, but not
 * when `src` is a regular file or a symlink that leads outside the repository.
 */
export function checkScope(repoRoot: string, scope: readonly string[]): string[] {
  const errors: string[] = []
  scope.forEach((spec, index) => {
    const where = `$.scope[${index}]`
    // Malformed and non-canonical paths are already reported by validateMissionForProposal.
    const parsed = normalizeRepoPath(spec, { allowLineRange: false, allowGlobs: false })
    if (!parsed.ok || parsed.canonicalSpec !== spec) return
    const path = parsed.filePath
    if (path === '.swarm' || path.startsWith('.swarm/')) {
      errors.push(`${where}: ${JSON.stringify(spec)} is inside .swarm/`)
      return
    }
    const abs = join(repoRoot, ...path.split('/'))
    let nearest = abs
    while (!entryExists(nearest)) {
      const parent = dirname(nearest)
      if (parent === nearest || !(parent === repoRoot || parent.startsWith(repoRoot + sep))) break
      nearest = parent
    }
    let real: string
    try {
      real = realpathSync(nearest)
    } catch (error) {
      errors.push(`${where}: ${JSON.stringify(spec)} goes through ${JSON.stringify(relative(repoRoot, nearest))}, which cannot be resolved: ${messageOf(error)}`)
      return
    }
    const rel = relative(repoRoot, real)
    if (escapes(rel)) {
      errors.push(`${where}: ${JSON.stringify(spec)} resolves outside the repository`)
      return
    }
    if (rel.split(sep)[0] === '.swarm' || rel.split(sep).includes('.git')) {
      errors.push(`${where}: ${JSON.stringify(spec)} resolves into .swarm/ or .git/`)
      return
    }
    if (nearest !== abs && !statSync(real).isDirectory()) {
      errors.push(`${where}: ${JSON.stringify(spec)} does not exist and its nearest existing ancestor ${JSON.stringify(relative(repoRoot, nearest))} is not a directory`)
    }
  })
  return errors
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The forgiving step before the strict proposal gate, for what Main Chat cannot get right itself:
 *
 * 1. A scope entry that is an absolute path inside the repository (`<repoRoot>/src/a.ts`, under
 *    the root as given or its realpath) becomes repo-relative (`src/a.ts`). Anything else is left
 *    as given, so an absolute path outside the repository, `..`, `.swarm/` and `.git/` are still
 *    refused by the gate.
 * 2. An omitted or empty `acceptance` defaults to the anchor's `must_be_true` assertions.
 * 3. An omitted or empty `outcome_anchor.anchor_hash` is stamped with the canonical hash. A
 *    non-empty one is kept as given, so a wrong one is still refused.
 *
 * Returns a new object (the input is not mutated); a non-object is returned unchanged.
 */
export function normalizeMissionInput(repo: string, given: unknown): unknown {
  // v0.1.16: the Mod's flat plan ({ id, goal, files, checks, verify, guards? }) becomes a full
  // MissionPacket, and a legacy `{ mission: {...} }` wrapper is unwrapped; a flat plan with problems
  // is left as given, so the strict gate below reports them.
  const input = missionInputOf(given)
  const raw = input.ok ? input.mission : given
  if (!isPlainRecord(raw)) return raw
  const mission: Record<string, unknown> = { ...raw }

  if (Array.isArray(mission.scope)) {
    // The root as given (the session's cwd, maybe through a symlink) and as resolved: both name
    // the same directory, since resolveRepoRoot refuses a path that is not the repository's root.
    const repoRoot = resolveRepoRoot(repo)
    const roots = new Set<string>([repoRoot, resolve(repo)])
    const prefixes = [...roots].map(root => (root.endsWith('/') ? root : `${root}/`))
    mission.scope = mission.scope.map(item => {
      if (typeof item !== 'string') return item
      const prefix = prefixes.find(candidate => item.startsWith(candidate))
      return prefix === undefined ? item : item.slice(prefix.length)
    })
  }

  const anchor = isPlainRecord(mission.outcome_anchor) ? { ...mission.outcome_anchor } : undefined
  if (anchor !== undefined) {
    mission.outcome_anchor = anchor
    const hash = anchor.anchor_hash
    if (hash === undefined || hash === null || hash === '') {
      try {
        anchor.anchor_hash = sha256Hex(anchorHashPreimage(anchor as Parameters<typeof anchorHashPreimage>[0]))
      } catch {
        // Not canonical JSON (a missing field): the gate reports the anchor itself.
        delete anchor.anchor_hash
      }
    }
  }

  const acceptance = mission.acceptance
  if (acceptance === undefined || acceptance === null || (Array.isArray(acceptance) && acceptance.length === 0)) {
    const mustBeTrue = anchor?.must_be_true
    if (Array.isArray(mustBeTrue)) {
      mission.acceptance = mustBeTrue.map(item => (isPlainRecord(item) && typeof item.assertion === 'string' ? item.assertion : '')).filter(text => text.trim() !== '')
    }
  }
  return mission
}

export function validateMission(repo: string, raw: unknown): MissionValidation {
  const repoRoot = resolveRepoRoot(repo)
  const errors: string[] = []
  const verdict = validateMissionForProposal(raw)
  if (!verdict.ok) errors.push(...verdict.errors)
  const mission = raw as Partial<MissionPacket> | undefined
  const anchor = typeof mission === 'object' && mission !== null ? mission.outcome_anchor : undefined
  let anchorHash: string | undefined
  // The hash is checked whenever the anchor itself is well formed, even if other fields are not.
  if (anchor !== undefined && validateOutcomeAnchor(anchor).ok) {
    const expected = sha256Hex(anchorHashPreimage(anchor))
    if (anchor.anchor_hash !== expected) {
      errors.push(`$.outcome_anchor.anchor_hash: ${anchor.anchor_hash} != sha256(canonical anchor) ${expected}`)
    } else {
      anchorHash = expected
    }
  }
  // v0.1.14: verification may be turned off only by a person, in the brief's own words.
  if (typeof mission === 'object' && mission !== null && mission.verification_mode === 'disabled' && !briefSaysNoVerification(mission)) {
    errors.push('INVALID_VERIFICATION_OPTOUT: $.verification_mode "disabled" needs the words "no verification" in the goal or a constraint; only the user can turn verification off')
  }
  if (Array.isArray(mission?.scope)) {
    const scopeErrors = checkScope(repoRoot, mission.scope.filter((item): item is string => typeof item === 'string'))
    for (const error of scopeErrors) if (!errors.includes(error)) errors.push(error)
  }
  let baseCommit: string | undefined
  try {
    baseCommit = resolveCommit(repoRoot, 'HEAD')
  } catch (error) {
    errors.push(`$: ${messageOf(error)}`)
  }
  return {
    ok: errors.length === 0,
    ...(verdict.ok ? { mission_hash: sha256Hex(canonicalJson(verdict.value)) } : {}),
    ...(anchorHash === undefined ? {} : { anchor_hash: anchorHash }),
    base_branch: resolveBaseBranch(repoRoot),
    ...(baseCommit === undefined ? {} : { base_commit: baseCommit }),
    ...(errors.length === 0 ? {} : { errors }),
  }
}
