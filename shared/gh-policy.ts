// The read-only boundary of gh_read (v0.1.16 real-world UX and DevOps), pure and shared: the Mod
// hook refuses a bad request before any process starts, and the supervisor (`gh-read`, and the
// Opus orchestrator/reviewer's in-process gh_read) checks it again before it runs `gh` with
// execFile (never a shell). No Node, no npm.

/** A GitHub login as `gh auth token --user` takes it. */
export const GH_USER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
/** `owner/repo`, as `gh -R` takes it. */
export const GH_REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/
/** The most gh_read hands back: past this the output is cut and a pagination hint added. */
export const GH_READ_OUTPUT_MAX_BYTES = 24 * 1024
export const GH_READ_MAX_ARGS = 64
export const GH_READ_ARG_MAX_CHARS = 8_000

/** Top-level gh commands that touch credentials, local settings or write-only resources. */
export const GH_BLOCKED_COMMANDS: readonly string[] = ['auth', 'config', 'alias', 'extension', 'gist', 'codespace', 'ssh-key', 'gpg-key']

/**
 * The read-only verbs gh_read runs, by top-level command. A nested entry names a third word
 * (`repo autolink list`). `status` takes no verb; `api` is checked flag by flag.
 */
export const GH_READ_VERBS: Readonly<Record<string, readonly string[] | Readonly<Record<string, readonly string[] | null>>>> = {
  issue: ['list', 'view', 'status'],
  pr: ['list', 'view', 'status', 'checks', 'diff'],
  run: ['list', 'view'],
  workflow: ['list', 'view'],
  release: ['list', 'view'],
  repo: { view: null, autolink: ['list', 'view'], 'deploy-key': ['list'] },
  ruleset: ['list', 'view', 'check'],
  project: ['list', 'view', 'field-list', 'item-list'],
  cache: ['list'],
  attestation: ['verify', 'trusted-root'],
  label: ['list'],
  variable: ['list', 'get'],
  // Names and dates only: gh never returns a secret's value.
  secret: ['list'],
  search: ['issues', 'prs', 'commits', 'code', 'repos'],
}

/** Commands that take `-R owner/repo`; gh_read adds it from the git remotes when it is missing. */
export const GH_REPO_FLAG_COMMANDS: readonly string[] = ['issue', 'pr', 'run', 'workflow', 'release', 'label', 'cache', 'variable', 'secret', 'ruleset']

/** Flags that open a browser, an editor or a never-ending watch: a side effect or a hang. */
const INTERACTIVE_FLAGS = new Set(['--web', '-w', '--watch', '--editor', '-e', '--interactive'])

/** REST `gh api` flags gh_read accepts, and whether each takes a value. Anything else is refused. */
const API_FLAGS: Readonly<Record<string, boolean>> = {
  '--method': true,
  '-X': true,
  '--jq': true,
  '-q': true,
  '--template': true,
  '-t': true,
  '--hostname': true,
  '--cache': true,
  '--preview': true,
  '-p': true,
  '--header': true,
  '-H': true,
  '--paginate': false,
  '--slurp': false,
  '--include': false,
  '-i': false,
  '--silent': false,
}
/** Body flags: any of them switches REST `gh api` to POST. GraphQL takes -f/-F/--field/--raw-field. */
const API_BODY_FLAGS = new Set(['-f', '-F', '--field', '--raw-field', '--input'])
const GRAPHQL_FIELD_FLAGS = new Set(['-f', '-F', '--field', '--raw-field'])

export type GhReadRequest = { argv: string[]; ghUser?: string; repo?: string; kind: 'command' | 'rest' | 'graphql' }
export type GhReadCheck = ({ ok: true } & GhReadRequest) | { ok: false; code: string; message: string }

const refuse = (code: string, message: string): GhReadCheck => ({ ok: false, code, message })

/** Splits `--flag=value` and glued short flags (`-XPOST`) into the flag and its value. */
function splitFlag(arg: string): { flag: string; value?: string } {
  if (arg.startsWith('--')) {
    const at = arg.indexOf('=')
    return at === -1 ? { flag: arg } : { flag: arg.slice(0, at), value: arg.slice(at + 1) }
  }
  if (/^-[A-Za-z]./.test(arg)) return { flag: arg.slice(0, 2), value: arg.slice(2).replace(/^=/, '') }
  return { flag: arg }
}

// ---------------------------------------------------------------------------------------------
// GraphQL: a deterministic lexer, so only read operations ever reach the API

/** The document with strings ("...", """...""") and # comments blanked out, so no keyword hides in them. */
export function stripGraphqlNoise(source: string): string {
  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i] as string
    if (source.startsWith('"""', i)) {
      const end = source.indexOf('"""', i + 3)
      i = end === -1 ? source.length : end + 3
      out += ' '
      continue
    }
    if (ch === '"') {
      i++
      while (i < source.length && source[i] !== '"' && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1
      i++
      out += ' '
      continue
    }
    if (ch === '#') {
      while (i < source.length && source[i] !== '\n') i++
      continue
    }
    out += ch
    i++
  }
  return out
}

export type GraphqlOperations = { queries: number; mutations: number; subscriptions: number; fragments: number; shorthand: number; balanced: boolean }

/** Counts the top-level definitions of a GraphQL document (strings and comments ignored). */
export function graphqlOperations(source: string): GraphqlOperations {
  const text = stripGraphqlNoise(source)
  const ops: GraphqlOperations = { queries: 0, mutations: 0, subscriptions: 0, fragments: 0, shorthand: 0, balanced: true }
  let depth = 0
  let parens = 0
  // A top-level `{` with no definition keyword before it is a shorthand query.
  let named = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if (ch === '(') parens++
    else if (ch === ')') parens--
    else if (ch === '{') {
      if (depth === 0 && parens === 0) {
        if (!named) ops.shorthand++
        named = false
      }
      depth++
    } else if (ch === '}') depth--
    else if (depth === 0 && parens === 0 && /[A-Za-z_]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(text[i - 1] as string))) {
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i))?.[0] ?? ''
      if (word === 'query') ops.queries++
      else if (word === 'mutation') ops.mutations++
      else if (word === 'subscription') ops.subscriptions++
      else if (word === 'fragment') ops.fragments++
      if (['query', 'mutation', 'subscription', 'fragment'].includes(word)) named = true
      i += word.length - 1
    }
    if (depth < 0 || parens < 0) ops.balanced = false
  }
  if (depth !== 0 || parens !== 0) ops.balanced = false
  return ops
}

function checkGraphql(rest: readonly string[]): GhReadCheck {
  const kept: string[] = []
  let query: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string
    if (arg === 'graphql') continue
    if (!arg.startsWith('-')) return refuse('GH_API_ARGS', `gh api graphql takes no second endpoint (got ${JSON.stringify(arg)}).`)
    const { flag, value: glued } = splitFlag(arg)
    if (flag === '--input') return refuse('GH_API_BODY', '--input sends an unchecked body; pass the query with -f query=... so gh_read can verify it is read-only.')
    if (flag === '-X' || flag === '--method') return refuse('GH_API_METHOD', 'gh api graphql takes no --method; gh_read verifies the query document instead.')
    const known = GRAPHQL_FIELD_FLAGS.has(flag) || flag in API_FLAGS
    if (!known) return refuse('GH_API_FLAG', `gh api graphql flag ${flag} is not allowed in gh_read (allowed: -f/-F key=value, --paginate, --slurp, --jq, --template, --hostname, -H "Accept: ...").`)
    const takesValue = GRAPHQL_FIELD_FLAGS.has(flag) || API_FLAGS[flag] === true
    let value = glued
    if (takesValue && value === undefined) {
      value = rest[i + 1]
      if (value === undefined) return refuse('GH_API_ARGS', `${flag} needs a value.`)
      i++
    }
    if (GRAPHQL_FIELD_FLAGS.has(flag)) {
      const at = (value as string).indexOf('=')
      if (at < 1) return refuse('GH_API_ARGS', `${flag} takes key=value (got ${JSON.stringify(value)}).`)
      const key = (value as string).slice(0, at)
      const fieldValue = (value as string).slice(at + 1)
      if (flag !== '-f' && flag !== '--raw-field' && fieldValue.startsWith('@')) return refuse('GH_API_BODY', `${flag} ${key}=@file reads an unchecked file; pass the value inline.`)
      if (key === 'query') {
        if (query !== undefined) return refuse('GH_GRAPHQL_AMBIGUOUS', 'pass exactly one query=... field.')
        query = fieldValue
      }
    }
    if ((flag === '-H' || flag === '--header') && !/^accept\s*:/i.test(value ?? '')) return refuse('GH_API_FLAG', 'gh_read allows only an Accept header (-H "Accept: ...").')
    kept.push(flag, ...(takesValue ? [value as string] : []))
  }
  if (query === undefined) return refuse('GH_GRAPHQL_NO_QUERY', 'gh api graphql needs -f query=\'query { ... }\'.')
  const ops = graphqlOperations(query)
  if (!ops.balanced) return refuse('GH_GRAPHQL_INVALID', 'the GraphQL document has unbalanced braces or parentheses.')
  if (ops.mutations > 0 || ops.subscriptions > 0) return refuse('GH_GRAPHQL_MUTATION', 'GraphQL mutations and subscriptions are refused: gh_read is read-only.')
  if (ops.queries + ops.shorthand === 0) return refuse('GH_GRAPHQL_NO_QUERY', 'the GraphQL document holds no query operation.')
  return { ok: true, kind: 'graphql', argv: ['api', 'graphql', ...kept] }
}

function checkRest(rest: readonly string[]): GhReadCheck {
  const kept: string[] = []
  let endpoint: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string
    if (!arg.startsWith('-') || arg === '-') {
      if (endpoint !== undefined) return refuse('GH_API_ARGS', `gh api takes one endpoint; got ${JSON.stringify(endpoint)} and ${JSON.stringify(arg)}.`)
      endpoint = arg
      continue
    }
    const { flag, value: glued } = splitFlag(arg)
    if (API_BODY_FLAGS.has(flag)) return refuse('GH_API_BODY', `${flag} sends a request body and switches gh api to POST; REST gh_read is GET-only (put query parameters in the endpoint, e.g. "repos/o/r/issues?state=open").`)
    const takesValue = API_FLAGS[flag]
    if (takesValue === undefined) return refuse('GH_API_FLAG', `gh api flag ${flag} is not allowed in gh_read (allowed: --jq, --template, --paginate, --slurp, --include, --silent, --cache, --hostname, --preview, -H "Accept: ...").`)
    let value = glued
    if (takesValue && value === undefined) {
      value = rest[i + 1]
      if (value === undefined) return refuse('GH_API_ARGS', `${flag} needs a value.`)
      i++
    }
    if (flag === '-X' || flag === '--method') {
      if ((value ?? '').toUpperCase() !== 'GET') return refuse('GH_API_METHOD', `gh api --method ${value ?? ''} is refused: REST gh_read runs GET only.`)
      continue
    }
    if ((flag === '-H' || flag === '--header') && !/^accept\s*:/i.test(value ?? '')) return refuse('GH_API_FLAG', 'gh_read allows only an Accept header (-H "Accept: ...").')
    kept.push(flag, ...(takesValue ? [value as string] : []))
  }
  if (endpoint === undefined) return refuse('GH_API_ARGS', 'gh api needs an endpoint, e.g. "repos/{owner}/{repo}/milestones".')
  if (endpoint.includes('://')) return refuse('GH_API_ARGS', 'give gh api a path endpoint (e.g. "repos/o/r/issues"), not a URL.')
  // GET at the protocol level, whatever the endpoint: gh never infers POST without a body flag.
  return { ok: true, kind: 'rest', argv: ['api', '--method', 'GET', ...kept, endpoint] }
}

function hasFlag(argv: readonly string[], ...flags: string[]): boolean {
  return argv.some(arg => flags.includes(arg.split('=')[0] as string))
}

/**
 * Checks one gh_read request: a non-empty string argv whose first word is a read-only gh command
 * and whose next word(s) one of its read verbs, a GET-only REST `gh api` call, or a GraphQL call
 * whose document holds queries only; plus an optional account and `owner/repo`. Returns the argv
 * to run (REST: `--method GET` forced).
 */
export function checkGhReadRequest(args: unknown, ghUser?: unknown, repo?: unknown): GhReadCheck {
  if (!Array.isArray(args) || args.length === 0) return refuse('GH_EMPTY_ARGS', 'args must be a non-empty array of gh arguments, e.g. ["issue", "list", "--milestone", "26"].')
  if (args.length > GH_READ_MAX_ARGS) return refuse('GH_INVALID_ARGS', `at most ${GH_READ_MAX_ARGS} arguments.`)
  for (const arg of args) {
    if (typeof arg !== 'string') return refuse('GH_INVALID_ARGS', 'every argument must be a string.')
    // eslint-disable-next-line no-control-regex
    if (arg.length > GH_READ_ARG_MAX_CHARS || /[\x00\r]/.test(arg)) return refuse('GH_INVALID_ARGS', `an argument is over ${GH_READ_ARG_MAX_CHARS} characters or holds a control character.`)
  }
  const argv = (args as string[]).slice()
  if (argv[0] === 'gh') argv.shift()
  const extra: { ghUser?: string; repo?: string } = {}
  if (ghUser !== undefined && ghUser !== null && ghUser !== '') {
    if (typeof ghUser !== 'string' || !GH_USER_PATTERN.test(ghUser)) return refuse('GH_INVALID_USER', 'gh_user must be a GitHub login: letters, digits and hyphens, at most 39 characters.')
    extra.ghUser = ghUser
  }
  if (repo !== undefined && repo !== null && repo !== '') {
    if (typeof repo !== 'string' || !GH_REPO_PATTERN.test(repo)) return refuse('GH_INVALID_REPO', 'repo must be "owner/name".')
    extra.repo = repo
  }
  const command = argv[0]
  if (command === undefined || command === '') return refuse('GH_EMPTY_ARGS', 'args must start with a gh command, e.g. "issue".')
  // Newlines are fine inside a GraphQL document, nowhere else.
  if (command !== 'api' && argv.some(arg => arg.includes('\n'))) return refuse('GH_INVALID_ARGS', 'an argument holds a newline.')
  if (command.startsWith('-')) return refuse('GH_INVALID_ARGS', `put the gh command first (e.g. ["issue", "list", ...]), not ${JSON.stringify(command)}.`)
  if (GH_BLOCKED_COMMANDS.includes(command)) return refuse('GH_BLOCKED_COMMAND', `gh ${command} is refused: gh_read never touches credentials, local settings, gists or codespaces.`)
  const interactive = argv.find(arg => INTERACTIVE_FLAGS.has(arg.split('=')[0] as string))
  if (interactive !== undefined) return refuse('GH_INTERACTIVE_FLAG', `${interactive.split('=')[0] as string} opens a browser, an editor or a watch; gh_read only prints.`)

  if (command === 'api') {
    const rest = argv.slice(1)
    const api = rest.includes('graphql') ? checkGraphql(rest) : checkRest(rest)
    return api.ok ? { ...api, ...extra } : api
  }
  if (command === 'status') {
    if (argv[1] !== undefined && !argv[1].startsWith('-')) return refuse('GH_WRITE_VERB', 'gh status takes flags only.')
    return { ok: true, kind: 'command', argv, ...extra }
  }
  const verbs = GH_READ_VERBS[command]
  if (verbs === undefined) return refuse('GH_UNSUPPORTED_COMMAND', `gh ${command} is not a gh_read command (use one of: ${[...Object.keys(GH_READ_VERBS), 'status', 'api'].join(', ')}).`)
  const verb = argv[1]
  if (Array.isArray(verbs)) {
    if (verb === undefined || !verbs.includes(verb)) return refuse('GH_WRITE_VERB', `gh ${command} ${verb ?? '(none)'} is not read-only; gh_read runs gh ${command} ${verbs.join(' | ')}.`)
  } else {
    const nested = verb === undefined ? undefined : (verbs as Record<string, readonly string[] | null>)[verb]
    if (verb === undefined || nested === undefined) return refuse('GH_WRITE_VERB', `gh ${command} ${verb ?? '(none)'} is not read-only; gh_read runs gh ${command} ${Object.keys(verbs).join(' | ')}.`)
    if (nested !== null && (argv[2] === undefined || !nested.includes(argv[2]))) return refuse('GH_WRITE_VERB', `gh ${command} ${verb} ${argv[2] ?? '(none)'} is not read-only; gh_read runs gh ${command} ${verb} ${nested.join(' | ')}.`)
  }
  // A whole-run log archive can be megabytes: ask for one job or the failed steps.
  if (command === 'run' && verb === 'view' && hasFlag(argv, '--log') && !hasFlag(argv, '--job', '-j', '--log-failed')) {
    return refuse('GH_RUN_LOG_ARCHIVE', 'gh run view --log dumps every job; add --job <id> or use --log-failed.')
  }
  return { ok: true, kind: 'command', argv, ...extra }
}

// ---------------------------------------------------------------------------------------------
// Repo resolution: owner/repo from a remote URL, custom SSH host aliases included

/**
 * `owner/repo` from a git remote URL: https, ssh:// and scp-style, with a custom SSH host alias
 * (`git@github-work:o/r.git`) treated as GitHub. Undefined for another forge or a local path.
 */
export function remoteSlug(url: string): string | undefined {
  const text = url.trim()
  let host: string
  let path: string
  const scheme = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(text)
  const scp = /^(?:[^@/]+@)?([^/:]+):(?!\/)(.+)$/.exec(text)
  if (scheme !== null) [host, path] = [scheme[1] as string, scheme[2] as string]
  else if (scp !== null) [host, path] = [scp[1] as string, scp[2] as string]
  else return undefined
  const isGithub = /(^|\.)github\.com$/i.test(host) || /github/i.test(host) || (!host.includes('.') && host !== 'localhost')
  if (!isGithub) return undefined
  const parts = path.replace(/\.git\/?$/, '').replace(/\/+$/, '').split('/')
  if (parts.length < 2) return undefined
  const slug = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
  return GH_REPO_PATTERN.test(slug) ? slug : undefined
}

/**
 * The argv with the repo made explicit: `-R owner/repo` for the commands that take it, the slug
 * for `repo view`, and `{owner}` / `{repo}` filled in `api` endpoints and GraphQL fields (gh's own
 * placeholder fill reads the remote and fails on SSH host aliases).
 */
export function withRepo(request: GhReadRequest, slug: string | undefined): string[] {
  const argv = request.argv.slice()
  if (slug === undefined) return argv
  const [owner, name] = slug.split('/') as [string, string]
  const command = argv[0] as string
  if (command === 'api') return argv.map(arg => arg.replace(/\{owner\}/g, owner).replace(/\{repo\}/g, name))
  if (hasFlag(argv, '-R', '--repo')) return argv
  if (command === 'repo') {
    if (argv[1] === 'view') return argv[2] === undefined || argv[2].startsWith('-') ? ['repo', 'view', slug, ...argv.slice(2)] : argv
    return [...argv, '-R', slug]
  }
  return GH_REPO_FLAG_COMMANDS.includes(command) ? [...argv, '-R', slug] : argv
}

// ---------------------------------------------------------------------------------------------
// Output

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length
}

/** Cuts output past GH_READ_OUTPUT_MAX_BYTES at a line, with a hint for fetching the rest. */
export function capGhOutput(text: string, maxBytes = GH_READ_OUTPUT_MAX_BYTES): { text: string; truncated: boolean; totalBytes: number } {
  const totalBytes = utf8Length(text)
  if (totalBytes <= maxBytes) return { text, truncated: false, totalBytes }
  let cut = text.slice(0, maxBytes)
  while (utf8Length(cut) > maxBytes) cut = cut.slice(0, Math.floor(cut.length * 0.95))
  const line = cut.lastIndexOf('\n')
  if (line > cut.length / 2) cut = cut.slice(0, line)
  const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`
  return {
    text: `${cut}\n… output truncated at ${kb(maxBytes)} of ${kb(totalBytes)}. Narrow the query: --limit N, --json <fields> with --jq, a search filter, api "?per_page=N&page=2", or GraphQL first: N, after: $endCursor.`,
    truncated: true,
    totalBytes,
  }
}

const LOG_SIGNAL = /##\[error\]|\berror\b|\bfail(?:ed|ure|ing)?\b|✗|\bpanic\b|exception|traceback|\bfatal\b|exit code [1-9]|exited with|AssertionError|ERR!/i

/**
 * A CI log over the cap, compacted: the first lines, every error/failure line with 2 lines of
 * context before and 4 after, and the last lines; elided stretches are marked. Logs under the cap
 * come back unchanged.
 */
export function compactRunLog(text: string, maxBytes = GH_READ_OUTPUT_MAX_BYTES): string {
  if (utf8Length(text) <= maxBytes) return text
  const lines = text.split('\n')
  const keep = new Set<number>()
  for (let i = 0; i < Math.min(15, lines.length); i++) keep.add(i)
  for (let i = Math.max(0, lines.length - 40); i < lines.length; i++) keep.add(i)
  lines.forEach((line, index) => {
    if (!LOG_SIGNAL.test(line)) return
    for (let j = Math.max(0, index - 2); j <= Math.min(lines.length - 1, index + 4); j++) keep.add(j)
  })
  const out: string[] = []
  let skipped = 0
  lines.forEach((line, index) => {
    if (keep.has(index)) {
      if (skipped > 0) out.push(`… ${skipped} log lines elided …`)
      skipped = 0
      out.push(line.length > 400 ? `${line.slice(0, 399)}…` : line)
    } else skipped++
  })
  if (skipped > 0) out.push(`… ${skipped} log lines elided …`)
  return out.join('\n')
}

// ---------------------------------------------------------------------------------------------
// Failure hints

/** GitHub logins named by `gh auth status` (logins only: the command's token lines are never kept). */
export function parseGhAccounts(statusText: string): string[] {
  const out: string[] = []
  for (const match of statusText.matchAll(/Logged in to \S+ (?:account|as) ([A-Za-z0-9][A-Za-z0-9-]{0,38})/g)) {
    const login = match[1] as string
    if (!out.includes(login)) out.push(login)
  }
  return out
}

/** A gh failure that a different account or a wider token scope might fix. */
export function looksLikeAuthFailure(text: string): boolean {
  return /HTTP 40[134]\b|\b40[134]\b|Not Found|Could not resolve to a|Resource not accessible|authentication|auth login|requires authentication|Bad credentials|SAML|INSUFFICIENT_SCOPES|scope/i.test(text)
}

export function multiAccountHint(accounts: readonly string[]): string | undefined {
  if (accounts.length < 2) return undefined
  return `Hint: multiple gh accounts detected (${accounts.join(', ')}); retry gh_read with gh_user if needed.`
}

/** The token scope a failed read most likely lacks: read:project (Projects v2), security_events (scanning alerts). */
export function missingScopeHint(argv: readonly string[]): string | undefined {
  const text = argv.join(' ')
  if (argv[0] === 'project' || /projectV2|projectsV2|ProjectV2/.test(text)) return 'Hint: Projects v2 needs the read:project scope: gh auth refresh -s read:project (add --user <login> for another account).'
  if (/code-scanning|secret-scanning|dependabot\/alerts|vulnerabilityAlerts/.test(text)) return 'Hint: scanning alerts need the security_events scope: gh auth refresh -s security_events.'
  return undefined
}
