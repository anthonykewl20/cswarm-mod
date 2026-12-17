// Test helpers: throwaway git repositories and a fetch that refuses to touch the network.
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect } from 'vitest'

import { classify } from '../shared/errors'
import type { ErrorClass } from '../shared/errors'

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

// ---------------------------------------------------------------------------------------------
// #97 (design §3.13): assert behaviour, not prose. A failure is asserted by its code and class, a
// run by its events, a CLI by its JSON error code; wording is asserted only as identifiers it names.
// review:check (spec/prose-assertion-baseline.json) flags new prose-pinning assertions.

/** What a call throws or a promise rejects with; the test fails when it returns or resolves instead. */
export async function failureOf(run: Promise<unknown> | (() => unknown)): Promise<unknown> {
  try {
    await (typeof run === 'function' ? run() : run)
  } catch (error) {
    return error
  }
  return expect.fail('expected a failure, but it succeeded')
}

/**
 * A failure with this `code`, classed `errorClass` (shared/errors `classify`: the class it carries,
 * else its table class). Returns it for structured checks on its other fields.
 */
export async function expectFailure(run: Promise<unknown> | (() => unknown), code: string, errorClass: ErrorClass): Promise<Error & { code: string }> {
  const error = await failureOf(run)
  expect(error, `failure ${code}`).toMatchObject({ code })
  expect(classify(error).class, `class of ${code}`).toBe(errorClass)
  return error as Error & { code: string }
}

/** A CLI run that exited non-zero with `{ ok: false, error: { code } }` on stdout. */
export function expectCliFailure(run: CliRun, code: string): void {
  expect(run.code, run.stderr).not.toBe(0)
  expect(run.json).toMatchObject({ ok: false, error: { code } })
}

/** The first event of `type` whose fields match `fields`; the test fails when there is none. */
export function expectEvent<E extends { type: string }>(events: readonly E[], type: E['type'], fields: Record<string, unknown> = {}): E {
  const match = events.find(event => event.type === type && expect.objectContaining(fields).asymmetricMatch(event))
  expect(match, `no ${type} event matching ${JSON.stringify(fields)} among ${events.map(event => event.type).join(', ') || 'no events'}`).toBeDefined()
  return match as E
}

/**
 * A user-facing text names each identifier (a command, code, status or path). An identifier is one
 * token: a name with whitespace is prose and is refused, so wording stays free to change.
 */
export function expectNames(text: string, ...names: string[]): void {
  for (const name of names) {
    if (name === '' || /\s/.test(name)) throw new Error(`expectNames takes identifiers, not prose: ${JSON.stringify(name)}`)
    expect(text, `names ${name}`).toContain(name)
  }
}

/**
 * #211: a one-shot event, so a spec orders its steps on events, not on how fast a loaded machine runs.
 * `within(ms)` waits for it, or `ms` at most (a fallback only a regression should reach), clears its
 * timer, and tells whether the event came (true) or the fallback did (false).
 */
export function oneShot(): { fire: () => void; within: (ms: number) => Promise<boolean> } {
  let fire: () => void = () => undefined
  let came = false
  const fired = new Promise<void>(resolve => (fire = resolve))
  return {
    fire: () => {
      came = true
      fire()
    },
    within: async ms => {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([fired, new Promise<void>(resolve => (timer = setTimeout(resolve, ms)))])
      clearTimeout(timer)
      return came
    },
  }
}
