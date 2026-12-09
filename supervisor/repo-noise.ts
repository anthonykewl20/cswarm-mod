// Repository noise: files no worker, scout or orchestrator should spend tokens or scan time on.
// Lockfiles, minified bundles and source maps, generated code, and vendored dependency trees.
// Pure and deterministic (path rules only, no stat, no read), so a 5,000-file monorepo filters in
// one pass over `git ls-files`. A path the caller names explicitly (a `path_prefix` inside
// `vendor/`) is still reachable: callers filter only what they enumerate themselves.

/** Directory names whose whole subtree is vendored or build output. */
export const NOISE_DIRS = ['node_modules', 'vendor', 'bower_components', '__pycache__', '.yarn', '.pnpm-store', '.next', '.nuxt', '.turbo'] as const
/** Exact basenames of dependency lockfiles. */
export const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'composer.lock', 'Cargo.lock', 'Gemfile.lock', 'poetry.lock', 'Pipfile.lock', 'go.sum'] as const

const NOISE_DIR_SET = new Set<string>(NOISE_DIRS)
const LOCKFILE_SET = new Set<string>(LOCKFILES)
const NOISE_SUFFIX = /(?:\.min\.(?:js|mjs|cjs|css)|\.(?:js|mjs|cjs|css)\.map|\.lock|\.pb\.go|_pb2\.py)$/
const GENERATED = /\.generated\.[A-Za-z0-9]+$/

export type NoiseKind = 'vendor' | 'lockfile' | 'minified' | 'generated'

/** Why a repo path is noise, or undefined when it is ordinary source. */
export function noiseKindOf(path: string): NoiseKind | undefined {
  const parts = path.split('/')
  const base = parts[parts.length - 1] ?? ''
  for (let i = 0; i < parts.length - 1; i++) if (NOISE_DIR_SET.has(parts[i] as string)) return 'vendor'
  if (LOCKFILE_SET.has(base) || base.endsWith('.lock')) return 'lockfile'
  if (GENERATED.test(base) || base.endsWith('.pb.go') || base.endsWith('_pb2.py')) return 'generated'
  if (NOISE_SUFFIX.test(base)) return 'minified'
  return undefined
}

export function isNoisePath(path: string): boolean {
  return noiseKindOf(path) !== undefined
}

/** True when the caller asked for this subtree on purpose (a prefix that is itself noise). */
export function prefixIsNoise(prefix: string): boolean {
  return prefix !== '' && prefix.split('/').some(part => NOISE_DIR_SET.has(part))
}

/** Splits enumerated paths into kept source and a count of skipped noise. */
export function partitionNoise(paths: readonly string[], prefix = ''): { kept: string[]; skipped: number } {
  if (prefixIsNoise(prefix)) return { kept: [...paths], skipped: 0 }
  const kept: string[] = []
  let skipped = 0
  for (const path of paths) {
    if (isNoisePath(path)) skipped++
    else kept.push(path)
  }
  return { kept, skipped }
}

/** One ripgrep negated glob for a root Grep: .swarm/ and .git/ plus every noise rule above. */
export const NOISE_EXCLUDE_GLOB = `!{.swarm/**,.git/**,${NOISE_DIRS.map(dir => `**/${dir}/**`).join(',')},**/*.lock,${LOCKFILES.filter(name => !name.endsWith('.lock')).map(name => `**/${name}`).join(',')},**/*.min.*,**/*.map,**/*.generated.*,**/*.pb.go,**/*_pb2.py}`
