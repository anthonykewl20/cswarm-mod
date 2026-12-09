#!/usr/bin/env node
// Thin wrapper: the harvester is bundled from supervisor/harvest-telemetry.ts into dist/harvest-telemetry.mjs by `npm run build`.
//   npm run telemetry:harvest -- --repo <path> --scan-root <dir> [--dry-run] [--json] [--strict]
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const engine = fileURLToPath(new URL('../dist/harvest-telemetry.mjs', import.meta.url))
if (!existsSync(engine)) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: { code: 'BUILD_MISSING', message: `Run npm run build first: ${engine} does not exist` } })}\n`)
  process.exitCode = 1
} else {
  const { main } = await import(pathToFileURL(engine).href)
  process.exitCode = await main(process.argv.slice(2))
}
