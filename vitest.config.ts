import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const root = fileURLToPath(new URL('.', import.meta.url)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export default defineConfig({
  test: {
    include: ['spec/**/*.spec.ts'],
    exclude: ['tests/**', 'hooks/**', 'node_modules/**', 'dist/**'],
    // Rebuild dist/*.mjs first, so specs that spawn the bundled CLIs never run stale code.
    globalSetup: ['scripts/vitest-setup.mjs'],
    // v0.1.16: plain .mjs/.js outside the repo (the specs' temp repos and verify models) load through
    // Node's own loader, as in production, so the property checker's fresh-graph resolve hook applies.
    server: { deps: { external: [new RegExp(`^(?!${root}).*\\.m?js(\\?.*)?$`)] } },
  },
})
