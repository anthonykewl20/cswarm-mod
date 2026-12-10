// One scrubber for everything cswarm stages outside a repo: eval candidates (promote-failure-to-eval)
// and the multi-repo harvest (harvest-telemetry). Two passes:
//   1. scrubText / scrubDeep redact secrets, then normalize repo roots, home directories, /tmp paths,
//      any other user home (/home/<u>, /Users/<u>, C:\Users\<u>) and emails into placeholders;
//   2. findLeaks re-reads the scrubbed text and names anything that still looks like a secret prefix,
//      a raw host path, an email or the local username. A record with a leak is never written.
import { homedir, userInfo } from 'node:os'
import { readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

export type ScrubContext = { repoRoots: string[]; home?: string; secrets?: string[]; username?: string }

export const REDACTED = '<REDACTED_SECRET>'

/** Secret patterns, most specific first (a JWT before a generic token, sk-ant before sk-). */
export const SECRET_RULES: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g, REDACTED],
  [/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, REDACTED],
  [/sk-ant-[A-Za-z0-9_-]+/g, REDACTED],
  [/sk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/github_pat_[A-Za-z0-9_]+/g, REDACTED],
  [/gh[pousr]_[A-Za-z0-9_]+/g, REDACTED],
  [/AKIA[0-9A-Z]{16}/g, REDACTED],
  [/xox[baprs]-[A-Za-z0-9-]+/g, REDACTED],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`],
  [/\b(x-api-key)(\s*[:=]\s*)["']?[^\s"',;]+["']?/gi, `$1$2${REDACTED}`],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, `$1${REDACTED}@`],
  [/\b([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*)(\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'&;,]+)/gi, `$1$2${REDACTED}`],
]

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const TMP_PATH = /\/tmp\/[A-Za-z0-9._/-]*/g
/** Any user's home, not only this machine's: `/home/<u>`, `/Users/<u>`, `C:\Users\<u>`. */
const OTHER_HOMES: readonly RegExp[] = [/\/(?:home|Users)\/[^/\s"'`:),\]]+/g, /\b[A-Za-z]:\\+Users\\+[^\\\s"'`:),\]]+/g]

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Redacts secrets only (the literal `secrets` first, then SECRET_RULES), leaving paths, emails
 * and names as they are: for text handed back to the person, such as gh_read output.
 */
export function scrubSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const secret of secrets) if (secret.length >= 8) out = out.split(secret).join(REDACTED)
  for (const [pattern, replacement] of SECRET_RULES) out = out.replace(pattern, replacement)
  return out
}

/** Redacts secrets, then normalizes paths and emails, in one string. */
export function scrubText(text: string, context: ScrubContext): string {
  let out = text
  for (const secret of context.secrets ?? []) if (secret.length >= 16) out = out.split(secret).join(REDACTED)
  for (const [pattern, replacement] of SECRET_RULES) out = out.replace(pattern, replacement)
  // Longest root first, so a realpath never leaves a prefix of a longer literal behind.
  const roots = [...new Set(context.repoRoots.filter(root => root.length > 1))].sort((a, b) => b.length - a.length)
  for (const root of roots) out = out.replace(new RegExp(`${escapeRegExp(root)}(?=$|[/\\s"'\`:),\\]])`, 'g'), '<REPO_ROOT>')
  if (context.home !== undefined && context.home.length > 1) out = out.replace(new RegExp(`${escapeRegExp(context.home)}(?=$|[/\\s"'\`:),\\]])`, 'g'), '<HOME>')
  out = out.replace(TMP_PATH, '<TMP_PATH>')
  for (const pattern of OTHER_HOMES) out = out.replace(pattern, '<HOME>')
  out = out.replace(EMAIL, '<EMAIL>')
  if (context.username !== undefined && context.username.length >= 3) out = out.replace(new RegExp(`\\b${escapeRegExp(context.username)}\\b`, 'g'), '<USER>')
  return out
}

/** Scrubs every string in a JSON value (keys included), recursively. */
export function scrubDeep<T>(value: T, context: ScrubContext): T {
  if (typeof value === 'string') return scrubText(value, context) as T
  if (Array.isArray(value)) return value.map(item => scrubDeep(item, context)) as T
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[scrubText(key, context)] = scrubDeep(item, context)
    return out as T
  }
  return value
}

function localUsername(): string | undefined {
  try {
    return userInfo().username
  } catch {
    return process.env.USER ?? process.env.USERNAME
  }
}

/**
 * The scrub context of one repo: its literal, resolved and real paths, $HOME, and the receipt key
 * (`<swarmDir>/receipt.key`, `<repo>/.swarm` by default) as a literal secret.
 */
export function scrubContextFor(repo: string, options: { swarmDir?: string; extraRoots?: readonly string[]; username?: boolean } = {}): ScrubContext {
  const roots = [repo, resolve(repo), ...(options.extraRoots ?? [])]
  for (const root of [repo, ...(options.extraRoots ?? [])]) {
    try {
      roots.push(realpathSync(root))
    } catch {
      // A repo that is gone still has its literal path scrubbed.
    }
  }
  const secrets: string[] = []
  try {
    const key = readFileSync(join(options.swarmDir ?? join(repo, '.swarm'), 'receipt.key'), 'utf8').trim()
    if (/^[0-9a-f]{64}$/.test(key)) secrets.push(key)
  } catch {
    // No key, nothing to redact.
  }
  let home: string | undefined
  try {
    home = process.env.HOME ?? homedir()
  } catch {
    home = undefined
  }
  const username = options.username === true ? localUsername() : undefined
  return { repoRoots: roots, ...(home === undefined ? {} : { home }), secrets, ...(username === undefined ? {} : { username }) }
}

// ---------------------------------------------------------------------------------------------
// Pass 2: the leak verifier

export type LeakRule = { id: string; pattern: RegExp }

/** What must never survive scrubbing. A redacted `Bearer <REDACTED_SECRET>` is not a leak. */
export const LEAK_RULES: readonly LeakRule[] = [
  { id: 'sk-ant-', pattern: /sk-ant-/ },
  { id: 'sk-proj-', pattern: /sk-proj-/ },
  { id: 'sk-', pattern: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { id: 'ghp_', pattern: /\bgh[pousr]_[A-Za-z0-9]/ },
  { id: 'github_pat_', pattern: /github_pat_/ },
  { id: 'AKIA', pattern: /AKIA[0-9A-Z]{12}/ },
  { id: 'xoxb-', pattern: /\bxox[baprs]-/ },
  { id: '-----BEGIN', pattern: /-----BEGIN/ },
  { id: 'Bearer', pattern: /\bBearer\s+(?!<REDACTED_SECRET>)\S/i },
  { id: 'jwt', pattern: /eyJ[A-Za-z0-9_-]{8,}\.eyJ/ },
  { id: '/home/', pattern: /\/home\// },
  { id: '/Users/', pattern: /\/Users\// },
  { id: '/tmp/', pattern: /\/tmp\// },
  { id: 'C:\\Users\\', pattern: /[A-Za-z]:\\+Users\\/ },
  { id: 'email', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
]

/** The ids of every leak rule that `text` still trips (plus `username` / `literal` for the extras). */
export function findLeaks(text: string, extras: { username?: string; literals?: readonly string[] } = {}): string[] {
  const hits = LEAK_RULES.filter(rule => rule.pattern.test(text)).map(rule => rule.id)
  if (extras.username !== undefined && extras.username.length >= 3 && new RegExp(`\\b${escapeRegExp(extras.username)}\\b`).test(text)) hits.push('username')
  if ((extras.literals ?? []).some(literal => literal.length > 1 && text.includes(literal))) hits.push('literal')
  return hits
}

/** Every string inside a JSON value (keys included), for findLeaks. */
export function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(stringsOf)
  if (typeof value === 'object' && value !== null) return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => [key, ...stringsOf(item)])
  return []
}

/** findLeaks over a whole JSON value. */
export function findLeaksDeep(value: unknown, extras: { username?: string; literals?: readonly string[] } = {}): string[] {
  return [...new Set(stringsOf(value).flatMap(text => findLeaks(text, extras)))].sort()
}
