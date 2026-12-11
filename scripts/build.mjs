// Bundles the supervisor CLIs for Node 24. The Agent SDK stays external (resolved from node_modules).
import { build } from 'esbuild'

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
