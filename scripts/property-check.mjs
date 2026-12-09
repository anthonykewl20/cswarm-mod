#!/usr/bin/env node
// Zero-trust BFS block/seam property checker. Thin wrapper: the checker is bundled from
// supervisor/property-checker.ts into dist/property-check.mjs by `npm run build`.
//   node scripts/property-check.mjs --model <path.mjs> [--repo <worktreeOrRoot>] [--max-states 5000] [--max-depth 30] [--require-liveness] [--json]
// Prints one [CSWARM_PROPERTY_RECEIPT] line; exit 0 ok, 1 failed, 2 usage error.
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const engine = fileURLToPath(new URL('../dist/property-check.mjs', import.meta.url))
if (!existsSync(engine)) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: { code: 'BUILD_MISSING', message: `Run npm run build first: ${engine} does not exist` } })}\n`)
  process.exitCode = 1
} else {
  const { main } = await import(pathToFileURL(engine).href)
  process.exitCode = await main(process.argv.slice(2))
}
