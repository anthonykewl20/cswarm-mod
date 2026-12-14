// Bundles the supervisor CLIs for Node 24. The Agent SDK stays external (resolved from node_modules).
import { build as esbuild } from 'esbuild'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

// v0.1.18: every bundle is written atomically (a temp file renamed over it) and only when its bytes
// change. esbuild wrote in place, so a spec or a second suite spawning dist/*.mjs while another
// build ran (review:check beside `vitest run`) could execute a half-written bundle.
async function build(options) {
  const result = await esbuild({ ...options, write: false })
  for (const file of result.outputFiles) {
    let same = false
    try {
      same = Buffer.compare(readFileSync(file.path), Buffer.from(file.contents)) === 0
    } catch {
      // Not built yet.
    }
    if (same) continue
    mkdirSync(dirname(file.path), { recursive: true })
    const temp = `${file.path}.tmp-${process.pid}`
    writeFileSync(temp, file.contents)
    renameSync(temp, file.path)
  }
  return result
}

const entries = {
  'supervisor-cli': 'supervisor/cli.ts',
  'measure-task': 'supervisor/measure-task.ts',
  'plan-waves': 'supervisor/plan-waves.ts',
  'analyze-telemetry': 'supervisor/analyze-telemetry.ts',
  'promote-failure-to-eval': 'supervisor/promote-failure-to-eval.ts',
  'e2e-smoke': 'supervisor/e2e-smoke.ts',
  'harvest-telemetry': 'supervisor/harvest-telemetry.ts',
  'code-review-check': 'supervisor/code-review-check.ts',
  'property-check': 'supervisor/property-checker.ts',
  'verify-row-runner': 'supervisor/verify-row-runner.ts',
  'enterprise-soak': 'supervisor/enterprise-soak.ts',
}

for (const [name, entry] of Object.entries(entries)) {
  await build({
    entryPoints: [entry],
    outfile: `dist/${name}.mjs`,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    bundle: true,
    external: ['@anthropic-ai/claude-agent-sdk'],
    sourcemap: true,
    logLevel: 'info',
  })
}

// The dashboard pane, bundled for the $0 enterprise soak only (the Mod engine loads hooks/ itself):
// a plain-object `h` stands in for the Mod JSX runtime so the soak can lay the real tree out.
await build({
  entryPoints: ['hooks/pane-view.tsx'],
  outfile: 'dist/pane-view.mjs',
  platform: 'node',
  format: 'esm',
  target: 'node24',
  bundle: true,
  jsx: 'transform',
  jsxFactory: 'h',
  jsxFragment: 'Fragment',
  banner: { js: "const Fragment = 'Fragment'; const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(child => child !== false && child !== null && child !== undefined && child !== true) });" },
  logLevel: 'info',
})

// v0.1.17: pin the source digests the bundles were built from, so `doctor` judges freshness by
// content, not mtimes (a plugin cache copied file by file gives sources newer mtimes than dist/).
// Same digest as supervisor/doctor.ts sourceTreeDigest: *.ts/*.tsx, recursive, sorted, `path\0bytes\0`.
{
  const { createHash } = await import('node:crypto')
  const { existsSync, readdirSync, readFileSync, writeFileSync } = await import('node:fs')
  const digest = dir => {
    if (!existsSync(dir)) return undefined
    const files = []
    const walk = rel => {
      for (const entry of readdirSync(rel, { withFileTypes: true })) {
        const child = `${rel}/${entry.name}`
        if (entry.isDirectory()) walk(child)
        else if (entry.isFile() && /\.tsx?$/.test(entry.name)) files.push(child)
      }
    }
    walk(dir)
    const hash = createHash('sha256')
    for (const file of files.sort()) hash.update(`${file}\0`).update(readFileSync(file)).update('\0')
    return hash.digest('hex')
  }
  const sources = {}
  for (const dir of ['supervisor', 'shared', 'hooks']) {
    const value = digest(dir)
    if (value !== undefined) sources[dir] = value
  }
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version
  writeFileSync('dist/.build-meta.json', `${JSON.stringify({ schema_version: 1, version, sources }, null, 2)}\n`)
}
