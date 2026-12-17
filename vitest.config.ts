import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['spec/**/*.spec.ts'],
    exclude: ['tests/**', 'hooks/**', 'node_modules/**', 'dist/**'],
    // Rebuild dist/*.mjs first, so specs that spawn the bundled CLIs never run stale code.
    globalSetup: ['scripts/vitest-setup.mjs'],
    // v0.1.17: each spec file's tracked temp dirs are removed after it, so a run leaks nothing to /tmp.
    setupFiles: ['spec/temp-cleanup-setup.ts'],
    // #210: a test that builds git or fs fixtures, or spawns a bundled CLI, can pass 5 s on a busy host (load 30 on
    // 16 cores) without being slow. A 30 s default stops those timeouts; it adds no retry and changes no parallelism,
    // and a test that must be fast asserts its own elapsed time.
    testTimeout: 30_000,
  },
})
