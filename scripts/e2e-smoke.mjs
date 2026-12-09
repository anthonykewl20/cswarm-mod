#!/usr/bin/env node
// Sandbox E2E smoke. Thin wrapper: the runner is bundled from supervisor/e2e-smoke.ts into
// dist/e2e-smoke.mjs by `npm run build`. Lives in scripts/, never tests/ (reserved for claude plugin test).
//   node scripts/e2e-smoke.mjs --dry-run       offline, 0 model tokens (the default; npm run test:e2e)
//   node scripts/e2e-smoke.mjs --dry-run --repeat 2 --compact   twice, equal digests, <= 25 lines (npm run test:e2e:idempotent)
//   node scripts/e2e-smoke.mjs --live-smoke    manual only: 1 real Haiku scout + 1 two-turn SDK worker (one forced read_slice) (billed)
//   add --keep-sandbox to keep /tmp/swarm-sandbox afterwards (otherwise it and every temp dir are removed)
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const engine = fileURLToPath(new URL('../dist/e2e-smoke.mjs', import.meta.url))
if (!existsSync(engine)) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: { code: 'BUILD_MISSING', message: `Run npm run build first: ${engine} does not exist` } })}\n`)
  process.exitCode = 1
} else {
  const { main } = await import(pathToFileURL(engine).href)
  process.exitCode = await main(process.argv.slice(2))
}
