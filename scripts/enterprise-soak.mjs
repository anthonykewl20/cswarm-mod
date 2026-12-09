#!/usr/bin/env node
// $0 enterprise soak. Thin wrapper: the runner is bundled from supervisor/enterprise-soak.ts into
// dist/enterprise-soak.mjs (and the pane into dist/pane-view.mjs) by `npm run build`.
//   node scripts/enterprise-soak.mjs --repeat 2 --compact   twice, equal digests (npm run test:soak)
// Contributor tooling: neither this wrapper nor its bundle ships in the npm package.
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const engine = fileURLToPath(new URL('../dist/enterprise-soak.mjs', import.meta.url))
if (!existsSync(engine)) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: { code: 'BUILD_MISSING', message: `Run npm run build first: ${engine} does not exist` } })}\n`)
  process.exitCode = 1
} else {
  const { main } = await import(pathToFileURL(engine).href)
  process.exitCode = await main(process.argv.slice(2))
}
