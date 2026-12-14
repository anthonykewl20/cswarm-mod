// Test helpers: throwaway git repositories and a fetch that refuses to touch the network.
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const made: string[] = []

export type TempRepo = {
  root: string
  write(path: string, content: string | Uint8Array): void
  git(...args: string[]): string
  commit(message?: string): string
}

/** A fresh repo on branch main. With `commit: false`, HEAD stays unborn. */
export function tempRepo(options: { commit?: boolean } = {}): TempRepo {
  const root = mkdtempSync(join(tmpdir(), 'cswarm-spec-'))
  made.push(root)
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
    }).trim()
  git('init', '-q', '-b', 'main')
  const repo: TempRepo = {
    root,
    write(path, content) {
      const abs = join(root, path)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content)
    },
    git,
    commit(message = 'commit') {
      git('add', '-A')
      git('commit', '-q', '--allow-empty', '-m', message)
      return git('rev-parse', 'HEAD')
    },
  }
  if (options.commit !== false) {
    repo.write('README.md', '# fixture\n')
    repo.commit('init')
  }
  return repo
}

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cswarm-spec-'))
  made.push(dir)
  return dir
}

export function cleanupTemp(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
}

/** Any accidental network call fails the test loudly: Phase 2 makes zero live API calls. */
export function forbidNetwork(): void {
  globalThis.fetch = (() => {
    throw new Error('network access is forbidden in specs')
  }) as typeof fetch
}

/** The environment for spawned CLIs: no API key, so nothing can reach the network. */
export function offlineEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.ANTHROPIC_API_KEY
  delete env.ANTHROPIC_AUTH_TOKEN
  return env
}

export type CliRun = { code: number; stdout: string; stderr: string; json: Record<string, unknown> }

export function runCli(script: string, args: readonly string[], cwd: string): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env: offlineEnv() })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => (stdout += String(chunk)))
    child.stderr.on('data', chunk => (stderr += String(chunk)))
    child.on('error', reject)
    child.on('close', code => {
      let json: Record<string, unknown> = {}
      try {
        json = JSON.parse(stdout) as Record<string, unknown>
      } catch {
        json = {}
      }
      resolve({ code: code ?? -1, stdout, stderr, json })
    })
  })
}

/** Text of exactly `bytes` UTF-8 bytes, in 100-byte lines, ending with a newline. */
export function textOfBytes(bytes: number): string {
  if (bytes < 1) return ''
  const full = Math.floor((bytes - 1) / 100)
  const rest = bytes - full * 100
  return `${'a'.repeat(99)}\n`.repeat(full) + `${'b'.repeat(rest - 1)}\n`
}

/** A cswarm tool result without its `[clock: ...]` footer (v0.1.14), for specs that parse the body. */
export function stripClock(text: string): string {
  return text.replace(/\n\[clock: \d+s\/\d+s \| turn \d+\/(?:\d+|-)\]$/, '')
}

/**
 * v0.1.18: a CPU budget measured as the fastest of `runs` calls, so it times the code's own cost and
 * not the scheduling noise of a loaded machine (the full suite in parallel, review:check beside it).
 * Returns the first call's value.
 */
export function fastestOf<T>(run: () => T, runs = 3): { value: T; ms: number } {
  let value: T | undefined
  let ms = Infinity
  for (let round = 0; round < runs; round++) {
    const started = performance.now()
    const out = run()
    ms = Math.min(ms, performance.now() - started)
    if (round === 0) value = out
  }
  return { value: value as T, ms }
}
