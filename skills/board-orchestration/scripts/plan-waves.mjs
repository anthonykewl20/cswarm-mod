#!/usr/bin/env node
// Thin wrapper: the engine is bundled from supervisor/plan-waves.ts into dist/plan-waves.mjs by `npm run build`.
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const engine = fileURLToPath(new URL('../../../dist/plan-waves.mjs', import.meta.url))
if (!existsSync(engine)) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: { code: 'BUILD_MISSING', message: `Run npm run build first: ${engine} does not exist` } })}\n`)
  process.exitCode = 1
} else {
  const { main } = await import(pathToFileURL(engine).href)
  process.exitCode = await main(process.argv.slice(2))
}
