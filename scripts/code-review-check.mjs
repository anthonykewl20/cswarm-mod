#!/usr/bin/env node
// Thin wrapper: the $0 mechanical review gate is bundled from supervisor/code-review-check.ts into
// dist/code-review-check.mjs. On a clean checkout (no dist/) it bootstraps that bundle with
// scripts/build.mjs (esbuild only) first; the gate's own first check is the full `npm run build`.
//   npm run review:check                     static audit + build/validator/test gate (<= 35-line scorecard)
//   node scripts/code-review-check.mjs --static-only
// Contributor tooling: neither this wrapper nor its bundle ships in the npm package.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const engine = fileURLToPath(new URL('../dist/code-review-check.mjs', import.meta.url))
if (!existsSync(engine)) {
  const build = fileURLToPath(new URL('./build.mjs', import.meta.url))
  const run = spawnSync(process.execPath, [build], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' })
  if (run.status !== 0 || !existsSync(engine)) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: { code: 'BUILD_FAILED', message: `could not bootstrap ${engine}` } })}\n${run.stdout ?? ''}${run.stderr ?? ''}`)
    process.exit(1)
  }
}
const { main } = await import(pathToFileURL(engine).href)
process.exitCode = await main(process.argv.slice(2))
