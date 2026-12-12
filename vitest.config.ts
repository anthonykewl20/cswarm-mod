import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['spec/**/*.spec.ts'],
    exclude: ['tests/**', 'hooks/**', 'node_modules/**', 'dist/**'],
    // Rebuild dist/*.mjs first, so specs that spawn the bundled CLIs never run stale code.
    globalSetup: ['scripts/vitest-setup.mjs'],
    // v0.1.17: each spec file's tracked temp dirs are removed after it, so a run leaks nothing to /tmp.
    setupFiles: ['spec/temp-cleanup-setup.ts'],
  },
})
