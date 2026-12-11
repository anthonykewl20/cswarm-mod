// The $0 GitHub workflow and supply-chain auditor (v0.1.16 DevOps): deterministic, offline, no
// model. It runs in a worker's run_verify and the post-worker gate when a task touches
// .github/workflows/*, .github/actions/**/action.y*ml, .github/dependabot.yml or CODEOWNERS, before
// every review on the files the wave changed, and as `supervisor-cli audit-workflows`.
//
//   DEVOPS-01 untrusted ${{ github.event.* }} text expanded inside run: / github-script (blocking)
//   DEVOPS-02 a privileged trigger checking out the untrusted PR head (blocking)
//   DEVOPS-03 no explicit permissions: at the top or on every job (blocking when touched)
//   DEVOPS-04 a mutable @branch ref (blocking); an @tag where the repo pins SHAs (blocking), else a warning
//   DEVOPS-05 a job without timeout-minutes: (blocking when touched)
//   DEVOPS-06 cancel-in-progress: true on a deployment or release run (blocking)
//   DEVOPS-07 actions/cache in a release job; checkout keeping credentials next to third-party actions (warning)
//   DEVOPS-08 malformed YAML, a workflow without on:/jobs:, a bad dependabot.yml or CODEOWNERS owner (blocking)
//
// A file waives a rule with a comment naming it: `# cswarm-waive: DEVOPS-03 <why>`.
// When actionlint or zizmor is on PATH, it runs too (execFile, offline) and its findings join the digest.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { delimiter, join, relative, sep } from 'node:path'
import { thrownText } from '../shared/safe-json'

export type AuditSeverity = 'blocking' | 'warning'
export type AuditFinding = { rule: string; severity: AuditSeverity; file: string; line: number; message: string }
export type AuditReport = { files: string[]; findings: AuditFinding[]; blocking: number; warnings: number; waived: number; linters: string[] }

// ---------------------------------------------------------------------------------------------
// A YAML subset: block mappings and sequences, plain/quoted scalars, block scalars, flow values

export type YNode =
  | { kind: 'map'; line: number; entries: { key: string; line: number; value: YNode }[] }
  | { kind: 'seq'; line: number; items: YNode[] }
  | { kind: 'scalar'; line: number; value: string }

export class YamlError extends Error {
  constructor(
    readonly line: number,
    message: string,
  ) {
    super(message)
  }
}

type Line = { indent: number; text: string; line: number }

/** Drops a trailing ` # comment` outside quotes. */
function stripComment(text: string): string {
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if (quote !== null) {
      if (ch === '\\' && quote === '"') i++
      else if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      if (i === 0 || /[\s:[{,-]/.test(text[i - 1] as string)) quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1] as string))) return text.slice(0, i).trimEnd()
  }
  return text.trimEnd()
}

function unquote(raw: string, line: number): string {
  const text = raw.trim()
  if (text.startsWith('"')) {
    if (!text.endsWith('"') || text.length < 2) throw new YamlError(line, `unterminated double-quoted string: ${text.slice(0, 40)}`)
    return text.slice(1, -1).replace(/\\(["\\/nt])/g, (_, ch: string) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch))
  }
  if (text.startsWith("'")) {
    if (!text.endsWith("'") || text.length < 2) throw new YamlError(line, `unterminated single-quoted string: ${text.slice(0, 40)}`)
    return text.slice(1, -1).replace(/''/g, "'")
  }
  return text
}

/** `key: rest` at the start of a line, or null. Keys may be quoted. */
function splitKey(text: string): { key: string; rest: string } | null {
  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(?:\s+|$)(.*)$/.exec(text)
  if (quoted !== null) return { key: unquote(quoted[1] as string, 0), rest: (quoted[2] as string) ?? '' }
  const plain = /^([^\s"'#{[\]},&*!|>%@`-][^:#]*?|-[^\s:][^:#]*?)\s*:(?:\s+(.*)|$)$/.exec(text)
  if (plain === null) return null
  return { key: (plain[1] as string).trim(), rest: plain[2] ?? '' }
}

function flowValue(raw: string, line: number): YNode {
  const text = raw.trim()
  if (text.startsWith('[')) {
    if (!text.endsWith(']')) throw new YamlError(line, `unterminated flow sequence: ${text.slice(0, 40)}`)
    const inner = text.slice(1, -1).trim()
    return { kind: 'seq', line, items: inner === '' ? [] : inner.split(',').map(item => ({ kind: 'scalar' as const, line, value: unquote(item, line) })) }
  }
  if (text.startsWith('{')) {
    if (!text.endsWith('}')) throw new YamlError(line, `unterminated flow mapping: ${text.slice(0, 40)}`)
    const inner = text.slice(1, -1).trim()
    const entries = inner === '' ? [] : inner.split(',').map(pair => {
      const at = pair.indexOf(':')
      return { key: unquote(at === -1 ? pair : pair.slice(0, at), line), line, value: { kind: 'scalar' as const, line, value: at === -1 ? '' : unquote(pair.slice(at + 1), line) } }
    })
    return { kind: 'map', line, entries }
  }
  return { kind: 'scalar', line, value: unquote(text, line) }
}

export function parseYaml(source: string): YNode {
  const lines: Line[] = []
  source.replace(/\r\n/g, '\n').split('\n').forEach((raw, index) => {
    if (/^\t| \t/.test(raw.match(/^[ \t]*/)?.[0] ?? '') && raw.trim() !== '') throw new YamlError(index + 1, 'a tab in indentation')
    const indent = (raw.match(/^ */)?.[0] ?? '').length
    lines.push({ indent, text: raw.slice(indent), line: index + 1 })
  })
  let i = 0
  const isBlank = (line: Line) => line.text.trim() === '' || line.text.trimStart().startsWith('#') || line.text === '---' || line.text === '...'
  const skip = () => {
    while (i < lines.length && isBlank(lines[i] as Line)) i++
  }
  const isItem = (text: string) => text === '-' || text.startsWith('- ')

  const blockScalar = (parentIndent: number, header: string): string => {
    const out: string[] = []
    let base = -1
    while (i < lines.length) {
      const line = lines[i] as Line
      if (line.text.trim() !== '' && line.indent <= parentIndent) break
      if (line.text.trim() !== '' && base === -1) base = line.indent
      out.push(line.text.trim() === '' ? '' : ' '.repeat(Math.max(0, line.indent - base)) + line.text)
      i++
    }
    while (out.length > 0 && out[out.length - 1] === '') out.pop()
    return header.startsWith('>') ? out.join(' ') : out.join('\n')
  }

  const value = (rest: string, indent: number, line: number): YNode => {
    const text = stripComment(rest).trim()
    if (text === '') {
      skip()
      const next = lines[i]
      if (next !== undefined && (next.indent > indent || (next.indent === indent && isItem(next.text)))) return block(next.indent)
      return { kind: 'scalar', line, value: '' }
    }
    if (/^[|>][+-]?\d*$/.test(text)) return { kind: 'scalar', line, value: blockScalar(indent, text) }
    if (text.startsWith('&') || text.startsWith('*')) return { kind: 'scalar', line, value: text }
    // A plain, quoted or flow value may continue on more-indented lines (folded with spaces).
    let joined = text
    while (i < lines.length) {
      const next = lines[i] as Line
      if (next.text.trim() === '' || next.indent <= indent || next.text.trimStart().startsWith('#')) break
      const more = stripComment(next.text).trim()
      // As in YAML, a plain scalar cannot hold `key: value` on a continuation line (over-indented key).
      if (!/^["'[{]/.test(text) && splitKey(more) !== null) throw new YamlError(next.line, 'mapping values are not allowed here (check the indentation)')
      joined += ` ${more}`
      i++
    }
    return flowValue(joined, line)
  }

  const block = (indent: number): YNode => {
    skip()
    const first = lines[i] as Line
    if (isItem(first.text)) {
      const node: YNode = { kind: 'seq', line: first.line, items: [] }
      while (i < lines.length) {
        skip()
        const line = lines[i]
        if (line === undefined || line.indent < indent) break
        if (line.indent > indent) throw new YamlError(line.line, 'bad indentation in a sequence')
        if (!isItem(line.text)) break
        const content = line.text === '-' ? '' : line.text.slice(2)
        const offset = line.text === '-' ? 2 : 2 + (content.length - content.trimStart().length)
        if (content.trim() !== '' && splitKey(content.trimStart()) !== null) {
          // `- key: value` opens a mapping whose keys sit at the content's column.
          lines[i] = { indent: indent + offset, text: content.trimStart(), line: line.line }
          node.items.push(block(indent + offset))
        } else {
          i++
          node.items.push(value(content, indent, line.line))
        }
      }
      return node
    }
    const node: YNode = { kind: 'map', line: first.line, entries: [] }
    while (i < lines.length) {
      skip()
      const line = lines[i]
      if (line === undefined || line.indent < indent) break
      if (line.indent > indent) throw new YamlError(line.line, 'bad indentation')
      if (isItem(line.text)) break
      const pair = splitKey(stripComment(line.text))
      if (pair === null) throw new YamlError(line.line, `expected "key: value", got ${JSON.stringify(line.text.slice(0, 60))}`)
      if (node.entries.some(entry => entry.key === pair.key)) throw new YamlError(line.line, `duplicate key "${pair.key}"`)
      i++
      node.entries.push({ key: pair.key, line: line.line, value: value(pair.rest, indent, line.line) })
    }
    return node
  }

  skip()
  if (i >= lines.length) return { kind: 'map', line: 1, entries: [] }
  if ((lines[i] as Line).indent !== 0) throw new YamlError((lines[i] as Line).line, 'the document must start at column 1')
  const root = block(0)
  skip()
  if (i < lines.length) throw new YamlError((lines[i] as Line).line, 'unexpected content after the document')
  return root
}

const get = (node: YNode | undefined, key: string): YNode | undefined => (node?.kind === 'map' ? node.entries.find(entry => entry.key === key)?.value : undefined)
const scalar = (node: YNode | undefined): string | undefined => (node?.kind === 'scalar' ? node.value : undefined)
const entries = (node: YNode | undefined) => (node?.kind === 'map' ? node.entries : [])
const items = (node: YNode | undefined) => (node?.kind === 'seq' ? node.items : [])

// ---------------------------------------------------------------------------------------------
// Which files

export function devopsAuditKind(path: string): 'workflow' | 'action' | 'dependabot' | 'codeowners' | undefined {
  const p = path.replace(/\\/g, '/').replace(/^\.\//, '')
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(p)) return 'workflow'
  if (/^\.github\/actions\/(?:.+\/)?action\.ya?ml$/.test(p)) return 'action'
  if (/^\.github\/dependabot\.ya?ml$/.test(p)) return 'dependabot'
  if (/^(?:\.github\/|docs\/)?CODEOWNERS$/.test(p)) return 'codeowners'
  return undefined
}

/**
 * v0.1.16: a devops/config path (anything under `.github/`, a `Dockerfile*`, `dependabot.yml`,
 * `CODEOWNERS`). A task whose edit targets are all such paths is proven by the $0 static audit,
 * not by a test runner, so it records `static_audit` instead of wiring waivers.
 */
export function isDevopsConfigPath(path: string): boolean {
  const p = path.replace(/\\/g, '/').replace(/^\.\//, '')
  const base = p.split('/').pop() ?? ''
  return p.startsWith('.github/') || /^Dockerfile(?:[.-][\w.-]+)?$/.test(base) || /^dependabot\.ya?ml$/.test(base) || base === 'CODEOWNERS'
}

/** Every auditable file under .github/ (and CODEOWNERS), repo-relative, sorted. */
export function listDevopsFiles(repoRoot: string): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || !existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name)
      const stat = statSync(abs)
      if (stat.isDirectory()) walk(abs, depth + 1)
      else {
        const rel = relative(repoRoot, abs).split(sep).join('/')
        if (devopsAuditKind(rel) !== undefined) out.push(rel)
      }
    }
  }
  walk(join(repoRoot, '.github'), 0)
  for (const rel of ['CODEOWNERS', 'docs/CODEOWNERS']) if (existsSync(join(repoRoot, rel))) out.push(rel)
  return [...new Set(out)].sort()
}

// ---------------------------------------------------------------------------------------------
// Rules

const UNTRUSTED = /\$\{\{[^}]*?\b(?:github\.event\.(?:issue\.(?!number\b|id\b)[\w.]+|pull_request\.(?:title|body|head\.ref|head\.label|head\.repo\.default_branch)|comment\.body|review\.body|review_comment\.body|discussion\.(?!number\b|id\b)[\w.]+|discussion_comment\.body|commits(?:\[[^\]]*\]|\.\*)\.(?:message|author\.(?:name|email))|head_commit\.(?:message|author\.(?:name|email))|pages(?:\[[^\]]*\]|\.\*)\.(?:title|page_name)|workflow_run\.head_branch)|github\.head_ref)\b[^}]*\}\}/g
const PRIVILEGED_TRIGGERS = ['pull_request_target', 'workflow_run', 'issue_comment']
const UNTRUSTED_REF = /github\.event\.pull_request\.head\.(?:ref|sha)|github\.event\.workflow_run\.head_(?:sha|branch)|github\.head_ref|refs\/pull\//
const MUTABLE_REFS = new Set(['main', 'master', 'head', 'develop', 'dev', 'trunk', 'latest'])
const SHA_REF = /^[0-9a-f]{40}$/

type Ctx = { file: string; touched: boolean; pinsShas: boolean; add: (finding: Omit<AuditFinding, 'file'>) => void }

function triggersOf(on: YNode | undefined): string[] {
  if (on === undefined) return []
  if (on.kind === 'scalar') return [on.value]
  if (on.kind === 'seq') return on.items.map(item => scalar(item) ?? '')
  return on.entries.map(entry => entry.key)
}

function checkUses(ctx: Ctx, uses: string, line: number): void {
  if (uses.startsWith('./') || uses.startsWith('docker://')) return
  const at = uses.lastIndexOf('@')
  if (at === -1) {
    ctx.add({ rule: 'DEVOPS-04', severity: 'blocking', line, message: `\`uses: ${uses}\` has no @ref; pin it to a 40-char commit SHA (# vX.Y.Z)` })
    return
  }
  const ref = uses.slice(at + 1)
  const owner = uses.split('/')[0] ?? ''
  if (SHA_REF.test(ref)) return
  if (MUTABLE_REFS.has(ref.toLowerCase())) {
    ctx.add({ rule: 'DEVOPS-04', severity: 'blocking', line, message: `\`uses: ${uses}\` follows the mutable ref @${ref}; pin a 40-char commit SHA (# vX.Y.Z)` })
    return
  }
  if (owner === 'actions' || owner === 'github') return
  ctx.add({
    rule: 'DEVOPS-04',
    severity: ctx.pinsShas ? 'blocking' : 'warning',
    line,
    message: `\`uses: ${uses}\` is a movable tag${ctx.pinsShas ? ' while this repo pins SHAs' : ''}; pin the 40-char commit SHA (# ${ref})`,
  })
}

function checkScriptText(ctx: Ctx, text: string, line: number, where: string): void {
  for (const match of text.matchAll(UNTRUSTED)) {
    ctx.add({ rule: 'DEVOPS-01', severity: 'blocking', line, message: `untrusted ${match[0].replace(/\s+/g, ' ')} is expanded inside ${where}; bind it via env: and use "$VAR"` })
  }
}

function checkSteps(ctx: Ctx, steps: YNode | undefined, triggers: readonly string[]): { thirdParty: boolean; checkouts: { line: number; persist: boolean }[]; caches: number[] } {
  const facts = { thirdParty: false, checkouts: [] as { line: number; persist: boolean }[], caches: [] as number[] }
  for (const step of items(steps)) {
    const uses = scalar(get(step, 'uses'))
    const run = scalar(get(step, 'run'))
    const with_ = get(step, 'with')
    if (run !== undefined) {
      checkScriptText(ctx, run, get(step, 'run')?.line ?? step.line, 'run:')
      if (triggers.some(trigger => PRIVILEGED_TRIGGERS.includes(trigger)) && /gh pr checkout|git (?:fetch|checkout)[^\n]*(?:refs\/pull\/|head\.(?:ref|sha)|head_ref)/.test(run)) {
        ctx.add({ rule: 'DEVOPS-02', severity: 'blocking', line: step.line, message: `a ${triggers.filter(t => PRIVILEGED_TRIGGERS.includes(t)).join('/')} workflow fetches the untrusted PR head in run:` })
      }
    }
    if (uses === undefined) continue
    checkUses(ctx, uses, get(step, 'uses')?.line ?? step.line)
    const name = uses.split('@')[0] ?? ''
    if (!name.startsWith('actions/') && !name.startsWith('github/') && !name.startsWith('./')) facts.thirdParty = true
    if (name === 'actions/github-script') {
      const script = scalar(get(with_, 'script'))
      if (script !== undefined) checkScriptText(ctx, script, get(with_, 'script')?.line ?? step.line, 'github-script script:')
    }
    if (name === 'actions/checkout') {
      const ref = scalar(get(with_, 'ref')) ?? ''
      const repository = scalar(get(with_, 'repository')) ?? ''
      if (triggers.some(trigger => PRIVILEGED_TRIGGERS.includes(trigger)) && (UNTRUSTED_REF.test(ref) || /head\.repo\.full_name/.test(repository))) {
        ctx.add({ rule: 'DEVOPS-02', severity: 'blocking', line: step.line, message: `a ${triggers.filter(t => PRIVILEGED_TRIGGERS.includes(t)).join('/')} workflow checks out the untrusted PR head (${ref || repository}) with a privileged token` })
      }
      facts.checkouts.push({ line: step.line, persist: scalar(get(with_, 'persist-credentials')) !== 'false' })
    }
    if (name === 'actions/cache' || name.startsWith('actions/cache/')) facts.caches.push(step.line)
  }
  return facts
}

function auditWorkflow(ctx: Ctx, root: YNode, kind: 'workflow' | 'action'): void {
  if (kind === 'action') {
    const runs = get(root, 'runs')
    if (runs === undefined) {
      ctx.add({ rule: 'DEVOPS-08', severity: 'blocking', line: 1, message: 'action.yml has no runs:' })
      return
    }
    checkSteps(ctx, get(runs, 'steps'), [])
    return
  }
  const on = get(root, 'on') ?? get(root, 'true')
  const jobs = get(root, 'jobs')
  if (on === undefined) ctx.add({ rule: 'DEVOPS-08', severity: 'blocking', line: 1, message: 'the workflow has no on: trigger' })
  if (jobs === undefined || jobs.kind !== 'map' || jobs.entries.length === 0) {
    ctx.add({ rule: 'DEVOPS-08', severity: 'blocking', line: 1, message: 'the workflow has no jobs:' })
    return
  }
  const triggers = triggersOf(on)
  const releaseRun = triggers.includes('release') || /tags/.test(JSON.stringify(get(on, 'push') ?? ''))
  const topPermissions = get(root, 'permissions') !== undefined
  const workflowCancel = scalar(get(get(root, 'concurrency'), 'cancel-in-progress')) === 'true'
  const missingPermissions: string[] = []
  let thirdParty = false
  const checkouts: { line: number; persist: boolean }[] = []
  for (const job of jobs.entries) {
    const body = job.value
    const callsWorkflow = scalar(get(body, 'uses'))
    if (callsWorkflow !== undefined) checkUses(ctx, callsWorkflow, get(body, 'uses')?.line ?? job.line)
    if (get(body, 'permissions') === undefined) missingPermissions.push(job.key)
    if (callsWorkflow === undefined && get(body, 'timeout-minutes') === undefined) {
      ctx.add({ rule: 'DEVOPS-05', severity: ctx.touched ? 'blocking' : 'warning', line: job.line, message: `job "${job.key}" has no timeout-minutes: (a hung runner burns 6 hours)` })
    }
    const deploys = get(body, 'environment') !== undefined || releaseRun || /\b(?:deploy|release|publish)\b/i.test(job.key)
    const jobCancel = scalar(get(get(body, 'concurrency'), 'cancel-in-progress')) === 'true'
    if (deploys && (jobCancel || workflowCancel)) {
      ctx.add({ rule: 'DEVOPS-06', severity: 'blocking', line: get(body, 'concurrency')?.line ?? job.line, message: `job "${job.key}" deploys or releases yet cancel-in-progress: true can kill it mid-deploy; use false` })
    }
    const facts = checkSteps(ctx, get(body, 'steps'), triggers)
    thirdParty ||= facts.thirdParty
    checkouts.push(...facts.checkouts)
    const idToken = scalar(get(get(body, 'permissions'), 'id-token')) === 'write' || scalar(get(get(body, 'permissions'), 'attestations')) === 'write'
    if ((releaseRun || idToken || /\b(?:release|publish|attest)/i.test(job.key)) && facts.caches.length > 0) {
      for (const line of facts.caches) ctx.add({ rule: 'DEVOPS-07', severity: 'warning', line, message: `actions/cache in release job "${job.key}" risks cache poisoning; build release artifacts without a restored cache` })
    }
  }
  if (!topPermissions && missingPermissions.length > 0) {
    ctx.add({ rule: 'DEVOPS-03', severity: ctx.touched ? 'blocking' : 'warning', line: 1, message: `no top-level permissions: and job(s) ${missingPermissions.slice(0, 5).join(', ')} set none; add permissions: {} and grant per job` })
  }
  if (thirdParty) {
    for (const checkout of checkouts.filter(item => item.persist)) {
      ctx.add({ rule: 'DEVOPS-07', severity: 'warning', line: checkout.line, message: 'actions/checkout keeps the token in .git/config next to third-party actions; set persist-credentials: false' })
    }
  }
}

const ECOSYSTEMS = new Set(['bun', 'bundler', 'cargo', 'composer', 'devcontainers', 'docker', 'docker-compose', 'dotnet-sdk', 'elm', 'github-actions', 'gitsubmodule', 'gomod', 'gradle', 'helm', 'maven', 'mix', 'npm', 'nuget', 'pip', 'pub', 'swift', 'terraform', 'uv', 'vcpkg'])
const INTERVALS = new Set(['daily', 'weekly', 'monthly', 'quarterly', 'semiannually', 'yearly', 'cron'])

function auditDependabot(ctx: Ctx, root: YNode): void {
  if (scalar(get(root, 'version')) !== '2') ctx.add({ rule: 'DEVOPS-08', severity: 'blocking', line: 1, message: 'dependabot.yml needs version: 2' })
  const updates = get(root, 'updates')
  if (updates?.kind !== 'seq') {
    ctx.add({ rule: 'DEVOPS-08', severity: 'blocking', line: 1, message: 'dependabot.yml needs an updates: list' })
    return
  }
  for (const update of updates.items) {
    const ecosystem = scalar(get(update, 'package-ecosystem'))
    if (ecosystem === undefined || !ECOSYSTEMS.has(ecosystem)) ctx.add({ rule: 'DEVOPS-08', severity: 'blocking', line: update.line, message: `invalid package-ecosystem ${JSON.stringify(ecosystem ?? '')}` })
    if (get(update, 'directory') === undefined && get(update, 'directories') === undefined) ctx.add({ rule: 'DEVOPS-08', severity: 'blocking', line: update.line, message: 'an update needs directory: or directories:' })
    const interval = scalar(get(get(update, 'schedule'), 'interval'))
    if (interval === undefined || !INTERVALS.has(interval)) ctx.add({ rule: 'DEVOPS-08', severity: 'blocking', line: update.line, message: `invalid schedule.interval ${JSON.stringify(interval ?? '')}` })
    if (interval === 'cron' && scalar(get(get(update, 'schedule'), 'cronjob')) === undefined) ctx.add({ rule: 'DEVOPS-08', severity: 'blocking', line: update.line, message: 'schedule.interval: cron needs schedule.cronjob' })
  }
}

const OWNER = /^(?:@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?|[^\s@]+@[^\s@]+\.[^\s@]+)$/

function auditCodeowners(ctx: Ctx, text: string): void {
  text.split('\n').forEach((raw, index) => {
    const line = raw.replace(/(^|\s)#.*$/, '').trim()
    if (line === '' || line.startsWith('[')) return
    const [, ...owners] = line.split(/\s+/)
    for (const owner of owners) if (!OWNER.test(owner)) ctx.add({ rule: 'DEVOPS-08', severity: 'blocking', line: index + 1, message: `CODEOWNERS owner ${JSON.stringify(owner)} is not @user, @org/team or an email` })
  })
}

/** Whether any workflow under .github/workflows already pins a `uses:` to a 40-char SHA. */
export function repoPinsShas(repoRoot: string): boolean {
  return listDevopsFiles(repoRoot)
    .filter(file => devopsAuditKind(file) !== 'codeowners')
    .some(file => /uses:\s*['"]?[^@\s'"]+@[0-9a-f]{40}\b/.test(readFileSync(join(repoRoot, file), 'utf8')))
}

export type AuditOptions = { touched?: boolean; pinsShas?: boolean; linters?: boolean; pathEnv?: string }

/** Audits one file's text (repo-relative path). Pure apart from nothing: no disk, no process. */
export function auditDevopsText(file: string, text: string, options: { touched?: boolean; pinsShas?: boolean } = {}): AuditFinding[] {
  const kind = devopsAuditKind(file)
  if (kind === undefined) return []
  const findings: AuditFinding[] = []
  const ctx: Ctx = { file, touched: options.touched ?? true, pinsShas: options.pinsShas ?? false, add: finding => findings.push({ ...finding, file }) }
  if (kind === 'codeowners') auditCodeowners(ctx, text)
  else {
    let root: YNode
    try {
      root = parseYaml(text)
    } catch (error) {
      const line = error instanceof YamlError ? error.line : 1
      return [{ rule: 'DEVOPS-08', severity: 'blocking', file, line, message: `malformed YAML: ${thrownText(error)}` }]
    }
    if (kind === 'dependabot') auditDependabot(ctx, root)
    else auditWorkflow(ctx, root, kind)
  }
  const waived = new Set([...text.matchAll(/cswarm-waive:\s*((?:DEVOPS-\d\d[\s,]*)+)/g)].flatMap(match => (match[1] as string).match(/DEVOPS-\d\d/g) ?? []))
  return findings.map(finding => (waived.has(finding.rule) ? { ...finding, severity: 'warning' as const, message: `${finding.message} (waived)` } : finding))
}

function onPath(name: string, pathEnv: string): string | undefined {
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === '') continue
    const abs = join(dir, name)
    if (existsSync(abs)) return abs
  }
  return undefined
}

/** actionlint and zizmor, when installed: their readiness for /swarm-doctor (never required). */
export function optionalLinters(pathEnv = process.env.PATH ?? ''): { actionlint: boolean; zizmor: boolean; gh: boolean } {
  return { actionlint: onPath('actionlint', pathEnv) !== undefined, zizmor: onPath('zizmor', pathEnv) !== undefined, gh: onPath('gh', pathEnv) !== undefined }
}

/** Runs actionlint / zizmor (shell: false, offline) on the workflow files, as warnings. */
function runLinters(repoRoot: string, files: readonly string[], pathEnv: string): { names: string[]; findings: AuditFinding[] } {
  const workflows = files.filter(file => devopsAuditKind(file) === 'workflow' || devopsAuditKind(file) === 'action')
  const out = { names: [] as string[], findings: [] as AuditFinding[] }
  if (workflows.length === 0) return out
  const env = { PATH: pathEnv, HOME: process.env.HOME ?? '/', NO_COLOR: '1' }
  const actionlint = onPath('actionlint', pathEnv)
  if (actionlint !== undefined) {
    out.names.push('actionlint')
    const ran = spawnSync(actionlint, ['-no-color', '-format', '{{range $err := .}}{{$err.Filepath}}:{{$err.Line}}: {{$err.Message}} [{{$err.Kind}}]\n{{end}}', ...workflows.filter(file => devopsAuditKind(file) === 'workflow')], { cwd: repoRoot, env, encoding: 'utf8', timeout: 30_000, shell: false })
    for (const line of String(ran.stdout ?? '').split('\n').filter(Boolean).slice(0, 30)) {
      const match = /^(.+?):(\d+): (.*)$/.exec(line)
      if (match !== null) out.findings.push({ rule: 'ACTIONLINT', severity: 'warning', file: match[1] as string, line: Number(match[2]), message: (match[3] as string).slice(0, 200) })
    }
  }
  const zizmor = onPath('zizmor', pathEnv)
  if (zizmor !== undefined) {
    out.names.push('zizmor')
    const ran = spawnSync(zizmor, ['--offline', '--no-progress', '--format', 'plain', ...workflows], { cwd: repoRoot, env, encoding: 'utf8', timeout: 60_000, shell: false })
    for (const line of String(ran.stdout ?? '').split('\n').filter(line => /^(?:error|warning)\[/.test(line)).slice(0, 30)) {
      out.findings.push({ rule: 'ZIZMOR', severity: 'warning', file: workflows[0] as string, line: 1, message: line.slice(0, 200) })
    }
  }
  return out
}

/** Audits the given repo-relative files (default: every auditable file), plus optional linters. */
export function auditDevopsFiles(repoRoot: string, files?: readonly string[], options: AuditOptions = {}): AuditReport {
  const targets = (files ?? listDevopsFiles(repoRoot)).filter(file => devopsAuditKind(file) !== undefined && existsSync(join(repoRoot, file)))
  const pinsShas = options.pinsShas ?? repoPinsShas(repoRoot)
  const findings = targets.flatMap(file => auditDevopsText(file, readFileSync(join(repoRoot, file), 'utf8'), { touched: options.touched ?? true, pinsShas }))
  const linters = options.linters === false ? { names: [], findings: [] } : runLinters(repoRoot, targets, options.pathEnv ?? process.env.PATH ?? '')
  const all = [...findings, ...linters.findings].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule))
  return {
    files: targets,
    findings: all,
    blocking: all.filter(item => item.severity === 'blocking').length,
    warnings: all.filter(item => item.severity === 'warning').length,
    waived: all.filter(item => item.message.endsWith('(waived)')).length,
    linters: linters.names,
  }
}

/** A compact digest: one line per finding, blocking first, at most `max` lines. */
export function formatAuditDigest(report: AuditReport, max = 20): string {
  const head = `WORKFLOW_AUDIT: ${report.blocking} blocking, ${report.warnings} warning(s) in ${report.files.length} file(s)${report.linters.length === 0 ? '' : ` (+${report.linters.join(', ')})`}`
  const ordered = [...report.findings].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'blocking' ? -1 : 1))
  const lines = ordered.slice(0, max).map(item => `- ${item.severity === 'blocking' ? 'BLOCK' : 'warn'} ${item.rule} ${item.file}:${item.line} ${item.message}`)
  if (ordered.length > max) lines.push(`- … ${ordered.length - max} more`)
  return [head, ...lines].join('\n')
}
