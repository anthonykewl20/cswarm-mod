// gh_read's runner (`supervisor-cli gh-read`): one strictly read-only GitHub CLI query at $0 model
// tokens. The request passes shared/gh-policy.ts first; gh runs through execFile (never a shell),
// so no argument is ever parsed by sh. With gh_user, the account's token comes from
// `gh auth token --user <login>` and reaches only the query's own environment as GH_TOKEN; it is
// never printed, logged or returned, and every answer is scrubbed of secrets and capped at 24 KB.
import { execFile } from 'node:child_process'

import { capGhOutput, checkGhReadRequest, compactRunLog, looksLikeAuthFailure, missingScopeHint, multiAccountHint, parseGhAccounts, remoteSlug, withRepo } from '../shared/gh-policy'
import { discoverRepoProfile } from './repo-profile'
import { scrubSecrets } from './scrub'

export type GhExecResult = { code: number | null; stdout: string; stderr: string; error?: 'ENOENT' | 'TIMEOUT' }
export type GhExec = (file: string, args: readonly string[], options: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number }) => Promise<GhExecResult>

export type GhReadResult =
  | { ok: true; output: string; truncated: boolean; argv: string[]; gh_user?: string; repo?: string }
  | { ok: false; code: string; message: string; output?: string; hint?: string }

export const GH_QUERY_TIMEOUT_MS = 45_000
const GH_AUTH_TIMEOUT_MS = 10_000
const MAX_BUFFER = 16 * 1024 * 1024

/** execFile with `shell: false`: the arguments go to gh as they are. */
export const execGh: GhExec = (file, args, options) =>
  new Promise(resolve => {
    execFile(
      file,
      [...args],
      { cwd: options.cwd, env: options.env as NodeJS.ProcessEnv, timeout: options.timeoutMs, maxBuffer: MAX_BUFFER, shell: false, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null
        if (failure?.code === 'ENOENT') return resolve({ code: null, stdout: '', stderr: '', error: 'ENOENT' })
        if (failure?.killed === true) return resolve({ code: null, stdout: String(stdout), stderr: String(stderr), error: 'TIMEOUT' })
        resolve({ code: failure === null ? 0 : typeof failure.code === 'number' ? failure.code : 1, stdout: String(stdout), stderr: String(stderr) })
      },
    )
  })

/** The query's environment: no prompts, pagers, colors or update checks; GH_TOKEN only when given. */
function queryEnv(base: Record<string, string | undefined>, token?: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_PAGER: 'cat', PAGER: 'cat', NO_COLOR: '1', CLICOLOR: '0', GH_SPINNER_DISABLED: '1' }
  if (token !== undefined) {
    env.GH_TOKEN = token
    delete env.GITHUB_TOKEN
  }
  return env
}

export type GhReadOptions = {
  repoRoot: string
  args: unknown
  ghUser?: unknown
  repo?: unknown
  exec?: GhExec
  env?: Record<string, string | undefined>
  /** v0.2 E7.1 (#61): the answer's cap in bytes (default GH_READ_OUTPUT_MAX_BYTES); preflight's ticket fetch raises it. */
  maxOutputBytes?: number
}

/**
 * The repository's GitHub `owner/repo`, from the `upstream` remote, else `origin` (gh's own
 * order), with custom SSH host aliases normalized. Undefined outside a GitHub checkout.
 */
export async function resolveRepoSlug(repoRoot: string, exec: GhExec = execGh, env: Record<string, string | undefined> = process.env): Promise<string | undefined> {
  for (const remote of ['upstream', 'origin']) {
    const got = await exec('git', ['remote', 'get-url', remote], { cwd: repoRoot, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 5_000 }).catch(() => null)
    if (got === null || got.code !== 0) continue
    const slug = remoteSlug(got.stdout)
    if (slug !== undefined) return slug
  }
  return undefined
}

export async function runGhRead(options: GhReadOptions): Promise<GhReadResult> {
  return (await ghQuery(options, false)).result
}

/**
 * One query. `rawJson` (#73, runGhReadJson only): a successful answer comes back unscrubbed (still
 * capped), with the literal secrets to scrub it by, so JSON is parsed before any secret rule can eat
 * a quote or an escape; the caller scrubs each string leaf. Never handed out unscrubbed elsewhere.
 */
async function ghQuery(options: GhReadOptions, rawJson: boolean): Promise<{ result: GhReadResult; secrets: string[] }> {
  const kept: { secrets: string[] } = { secrets: [] }
  const result = await ghQueryResult(options, rawJson, kept)
  return { result, secrets: kept.secrets }
}

async function ghQueryResult(options: GhReadOptions, rawJson: boolean, kept: { secrets: string[] }): Promise<GhReadResult> {
  // v0.1.16: an omitted gh_user falls back to the account CLAUDE.md / AGENTS.md names ($0 profile).
  const omitted = options.ghUser === undefined || options.ghUser === null || options.ghUser === ''
  const ghUser = omitted ? discoverRepoProfile(options.repoRoot).defaultGhUser : options.ghUser
  const check = checkGhReadRequest(options.args, ghUser, options.repo)
  if (!check.ok) return { ok: false, code: check.code, message: check.message }
  const exec = options.exec ?? execGh
  const base = { ...(options.env ?? process.env) }
  // A parent GH_TOKEN must never stand in for the named account (nor leak into `gh auth token`).
  const authEnv = queryEnv(base)
  delete authEnv.GH_TOKEN
  delete authEnv.GITHUB_TOKEN

  let token: string | undefined
  if (check.ghUser !== undefined) {
    const auth = await exec('gh', ['auth', 'token', '--user', check.ghUser], { cwd: options.repoRoot, env: authEnv, timeoutMs: GH_AUTH_TIMEOUT_MS })
    if (auth.error === 'ENOENT') return { ok: false, code: 'GH_NOT_FOUND', message: 'the gh CLI is not on PATH: install it from https://cli.github.com and run gh auth login.' }
    token = auth.stdout.trim()
    if (auth.code !== 0 || token === '' || /\s/.test(token)) {
      return { ok: false, code: 'GH_USER_UNKNOWN', message: `gh has no token for account ${check.ghUser}: run \`gh auth login\` for it, or check the login with \`gh auth status\`.` }
    }
  }
  const secrets = token === undefined ? [] : [token]
  kept.secrets = secrets
  const scrub = (text: string) => scrubSecrets(text, secrets)

  // The repo, explicit: gh's own remote inference breaks on SSH host aliases (git@github-work:o/r).
  const slug = check.repo ?? (needsRepo(check.argv) ? await resolveRepoSlug(options.repoRoot, exec, base) : undefined)
  const argv = withRepo(check, slug)
  const ran = await exec('gh', argv, { cwd: options.repoRoot, env: queryEnv(token === undefined ? base : authEnv, token), timeoutMs: GH_QUERY_TIMEOUT_MS })
  const userField = { ...(check.ghUser === undefined ? {} : { gh_user: check.ghUser }), ...(slug === undefined ? {} : { repo: slug }) }
  if (ran.error === 'ENOENT') return { ok: false, code: 'GH_NOT_FOUND', message: 'the gh CLI is not on PATH: install it from https://cli.github.com and run gh auth login.' }
  if (ran.error === 'TIMEOUT') return { ok: false, code: 'GH_TIMEOUT', message: `gh did not answer within ${GH_QUERY_TIMEOUT_MS / 1000} s; narrow the query (--limit, a search filter).` }
  if (ran.code === 0) {
    const isLog = argv[0] === 'run' && argv[1] === 'view' && argv.some(arg => /^--log(?:-failed)?$/.test(arg))
    const capped = capGhOutput(rawJson ? ran.stdout : scrub(isLog ? compactRunLog(ran.stdout) : ran.stdout), options.maxOutputBytes)
    return { ok: true, output: capped.text, truncated: capped.truncated, argv, ...userField }
  }
  const output = capGhOutput(scrub(`${ran.stderr}${ran.stderr !== '' && ran.stdout !== '' ? '\n' : ''}${ran.stdout}`.trim())).text
  const hints: string[] = []
  if (looksLikeAuthFailure(output)) {
    const scope = missingScopeHint(argv)
    if (scope !== undefined) hints.push(scope)
    if (check.ghUser === undefined) {
      // Logins only: gh auth status also prints (masked) token lines, which are never kept.
      const status = await exec('gh', ['auth', 'status'], { cwd: options.repoRoot, env: authEnv, timeoutMs: GH_AUTH_TIMEOUT_MS }).catch(() => null)
      const accounts = status === null ? undefined : multiAccountHint(parseGhAccounts(`${status.stdout}\n${status.stderr}`))
      if (accounts !== undefined) hints.push(accounts)
    }
  }
  return { ok: false, code: `GH_EXIT_${ran.code ?? 1}`, message: `gh ${argv.slice(0, 2).join(' ')} exited ${ran.code ?? 1}`, output, ...(hints.length === 0 ? {} : { hint: hints.join('\n') }) }
}

export type GhReadJsonResult = { ok: true; value: unknown; argv: string[] } | { ok: false; code: string; message: string }

/** The cap of one JSON answer (#73): execFile's own buffer, so a JSON answer is never cut short. */
export const GH_JSON_MAX_BYTES = MAX_BUFFER

/** Every string leaf of a parsed answer scrubbed of secrets; keys and structure kept. */
function scrubJsonLeaves(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return scrubSecrets(value, secrets)
  if (Array.isArray(value)) return value.map(item => scrubJsonLeaves(item, secrets))
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubJsonLeaves(item, secrets)]))
  return value
}

/**
 * v0.2 E8.2 (#73): one gh_read query whose answer is JSON, for the milestone import. It runs through
 * the same read-only policy and account as runGhRead. The answer is parsed before it is scrubbed (a
 * secret rule run over JSON text can eat its quotes), then every string in it is scrubbed. An answer
 * over the cap is GH_ANSWER_TOO_LARGE (JSON is never parsed from a cut answer); one that does not
 * parse is GH_ANSWER_INVALID.
 */
export async function runGhReadJson(options: GhReadOptions): Promise<GhReadJsonResult> {
  const max = options.maxOutputBytes ?? GH_JSON_MAX_BYTES
  const { result, secrets } = await ghQuery({ ...options, maxOutputBytes: max }, true)
  if (!result.ok) return { ok: false, code: result.code, message: result.output === undefined || result.output === '' ? result.message : `${result.message}: ${result.output.split('\n')[0] ?? ''}` }
  const query = `gh ${result.argv.slice(0, 2).join(' ')}`
  if (result.truncated) return { ok: false, code: 'GH_ANSWER_TOO_LARGE', message: `${query} answered more than ${max} bytes; narrow the import` }
  let value: unknown
  try {
    value = JSON.parse(result.output) as unknown
  } catch {
    return { ok: false, code: 'GH_ANSWER_INVALID', message: `${query} answered no JSON` }
  }
  return { ok: true, value: scrubJsonLeaves(value, secrets), argv: result.argv }
}

/** Whether gh would need the repository: a -R command without one, or an api call with {owner}/{repo}. */
function needsRepo(argv: readonly string[]): boolean {
  if (argv.some(arg => /^(?:-R|--repo)(?:=|$)/.test(arg))) return false
  if (argv[0] === 'api') return argv.some(arg => /\{(?:owner|repo)\}/.test(arg))
  if (argv[0] === 'repo') return argv[1] !== 'view' || argv[2] === undefined || argv[2].startsWith('-')
  return ['issue', 'pr', 'run', 'workflow', 'release', 'label', 'cache', 'variable', 'secret', 'ruleset'].includes(argv[0] as string)
}
