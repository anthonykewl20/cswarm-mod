// Vitest globalSetup: rebuilds dist/*.mjs (esbuild only, no typecheck) before any spec runs, so a
// standalone `vitest run` never tests stale bundles. Fails the run if the build fails.
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

export default function setup() {
  const run = spawnSync(process.execPath, [join(ROOT, 'scripts', 'build.mjs')], { cwd: ROOT, encoding: 'utf8' })
  if (run.status !== 0) {
    throw new Error(`scripts/build.mjs failed (exit ${run.status ?? run.signal}):\n${run.stdout}${run.stderr}`)
  }
}
