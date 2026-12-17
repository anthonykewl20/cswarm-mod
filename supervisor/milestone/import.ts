// v0.2 E8.2 (#73) · the GitHub import (design §3.5): a milestone, a label or an issue list becomes
// the milestone's ticket ledger.
//
// Workers never see GitHub, so Main Chat hydrates the tickets once, here, through the read-only
// gh_read path (supervisor/gh-read.ts, shared/gh-policy.ts: REST is GET-only). For each ticket:
//   - its body goes whole (secrets scrubbed) to the ticket store read_ticket reads,
//     `.swarm/milestones/<id>/tickets/<n>.md` (supervisor/preflight.ts ticketFileRel);
//   - its open sub-issues become child tickets (`parent`, and `epic`: the topmost imported ancestor);
//   - its open `blocked_by` issues become `deps` (a closed blocker is satisfied and dropped);
//   - its acceptance items are its checkbox lines and its "must" / "should" lines;
//   - its batcher hints (#190): the files its body and acceptance items name, and a size
//     (supervisor/milestone/hints.ts), recorded on its event so a replay batches the same way.
// The ledger is written only through the milestone model (supervisor/milestone/model.ts): every
// added or changed ticket is one TICKET_IMPORTED event. A re-import is idempotent: a ticket whose
// record and body are unchanged writes nothing, and the report names exactly the tickets that changed.
//
// Order (#73 review): a ticket's body file is written before its event, so the ledger never points at
// a missing body_path; a crash in between leaves an orphan body the next import overwrites.
// Scope: the import never moves a ticket's status. A ticket the source no longer lists is reported in
// `not_in_source` and left as it is (the reconciler, #52, decides). An open blocker outside the import
// stays a dep and is reported in `unimported_deps`; the batcher (#74) holds such a ticket back.
//
// Id collision (#198): propose_mission's hydration keeps a mission's bodies in the same
// `.swarm/milestones/<id>/tickets` (supervisor/preflight.ts ticketStoreRel), with no milestone log.
// An id whose `tickets` exists but whose log has no MILESTONE_CREATED is a mission's store: the import
// refuses it (MILESTONE_IMPORT_ID_TAKEN, PREREQUISITE: pick another milestone id) rather than mix
// that mission's bodies into the ledger read_ticket serves. A path whose log cannot be read at all is
// refused the same way (fail closed). Checked before any gh query or write, and again just before the
// first write; a hydration landing in between is accepted (both are user-driven, as #191 accepts).

import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { resolveRepoSlug, runGhReadJson } from '../gh-read'
import type { GhExec } from '../gh-read'
import { ticketFileRel } from '../preflight'
import { scrubSecrets } from '../scrub'
import { CswarmError, writeFileAtomic } from '../support'
import { ticketHints } from './hints'
import { milestoneAt, openMilestoneStore } from './model'
import type { TicketImport, TicketRecord } from './model'

export type ImportSource = { kind: 'milestone'; value: string } | { kind: 'label'; value: string } | { kind: 'issues'; numbers: number[] }

export type ImportOptions = {
  repoRoot: string
  /** GitHub `owner/name`; default: the checkout's `upstream`, else `origin` remote (as gh-read resolves it). */
  repo?: string
  source: ImportSource
  /** The milestone id (a kebab-case slug); default: derived from the source (defaultMilestoneId). */
  id?: string
  ghUser?: string
  /** The gh runner: tests inject recorded answers, so no import spec reaches the network. */
  exec?: GhExec
  env?: Record<string, string | undefined>
  now?: () => Date
  /** The cap of one gh answer (default gh-read's GH_JSON_MAX_BYTES). */
  maxAnswerBytes?: number
}

/** One changed ticket and the record fields that changed (`body`: the stored body). */
export type TicketChange = { number: number; fields: string[] }

export type ImportReport = {
  milestone: string
  /** The milestone log, repo-relative. */
  dir: string
  tickets: number
  added: number[]
  changed: TicketChange[]
  unchanged: number
  /** Open blockers this import did not bring in: the ticket waits on them. */
  unimported_deps: { ticket: number; dep: number }[]
  /** Sub-issues and blockers in another repository: never a ticket, never a dep. */
  external: { ticket: number; relation: 'sub_issue' | 'blocked_by'; url: string }[]
  /** Ledger tickets the source no longer lists (closed, or moved out): kept, never deleted. */
  not_in_source: number[]
}

/** The most acceptance items kept per ticket, and the most chars each. */
export const ACCEPTANCE_MAX_ITEMS = 100
export const ACCEPTANCE_ITEM_MAX_CHARS = 500
const TITLE_MAX_CHARS = 2_000
/** A milestone or label list asks for this many issues; an answer of this many may be cut, so it is refused. */
export const ISSUE_LIST_LIMIT = 1000
const MILESTONE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const MILESTONE_ID_MAX_CHARS = 64

const CHECKBOX = /^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+(.*\S)\s*$/
const MUST_OR_SHOULD = /\b(?:must|should)\b/i
const FENCE = /^\s*(?:```|~~~)/
const LIST_MARKER = /^\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+)?/

/**
 * A body's acceptance items, in order and once each: every checkbox line (checked or not) and every
 * other line that says "must" or "should". Headings, HTML comments and fenced code are skipped.
 */
export function acceptanceItems(body: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  let fenced = false
  for (const line of body.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const box = CHECKBOX.exec(line)
    let item: string | undefined
    if (box !== null) item = box[1]
    else if (MUST_OR_SHOULD.test(line) && !/^\s*(?:#|<!--)/.test(line)) item = line.replace(LIST_MARKER, '')
    item = item?.replace(/\s+/g, ' ').trim()
    if (item === undefined || item === '') continue
    if (item.length > ACCEPTANCE_ITEM_MAX_CHARS) item = `${item.slice(0, ACCEPTANCE_ITEM_MAX_CHARS - 1)}…`
    if (seen.has(item)) continue
    seen.add(item)
    out.push(item)
    if (out.length === ACCEPTANCE_MAX_ITEMS) break
  }
  return out
}

/** The source the CLI names: exactly one of --milestone, --label or --issues (comma-separated numbers). */
export function importSourceOf(milestone: string | undefined, label: string | undefined, issues: string | undefined): ImportSource {
  const given = [milestone, label, issues].filter(value => value !== undefined)
  if (given.length !== 1) throw new CswarmError('USAGE', 'milestone import takes exactly one of --milestone <title|n>, --label <l> or --issues <n,...>')
  if (milestone !== undefined) return { kind: 'milestone', value: milestone }
  if (label !== undefined) return { kind: 'label', value: label }
  const numbers = (issues as string).split(',').map(part => part.trim().replace(/^#/, ''))
  if (!numbers.every(part => /^[1-9]\d{0,8}$/.test(part))) throw new CswarmError('USAGE', '--issues takes issue numbers, e.g. --issues 12,14')
  return { kind: 'issues', numbers: numbers.map(Number) }
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MILESTONE_ID_MAX_CHARS)
    .replace(/^-+|-+$/g, '')
}

/** The milestone id a source imports into when none is named: the milestone's slug, `label-<slug>`, or `issues-<numbers>`. */
export function defaultMilestoneId(source: ImportSource): string {
  if (source.kind === 'milestone') return slug(source.value)
  if (source.kind === 'label') return slug(`label-${source.value}`)
  return slug(`issues-${[...source.numbers].sort((a, b) => a - b).join('-')}`)
}

function sourceTitle(source: ImportSource): string {
  if (source.kind === 'milestone') return `Milestone ${source.value}`
  if (source.kind === 'label') return `Label ${source.value}`
  return `Issues ${source.numbers.map(n => `#${n}`).join(', ')}`
}

type GhIssue = { number: number; title: string; body: string; url: string; open: boolean; repoUrl?: string }

function readIssue(value: unknown, what: string): GhIssue {
  const raw = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const number = raw.number
  if (!Number.isSafeInteger(number) || (number as number) < 1 || typeof raw.title !== 'string') throw new CswarmError('GH_ANSWER_SHAPE', `${what}: gh answered an issue with no number or title`)
  const url = typeof raw.url === 'string' ? raw.url : typeof raw.html_url === 'string' ? raw.html_url : ''
  if (url === '') throw new CswarmError('GH_ANSWER_SHAPE', `${what}: issue #${number as number} has no url`)
  return {
    number: number as number,
    title: raw.title.trim() === '' ? `#${number as number}` : raw.title.slice(0, TITLE_MAX_CHARS),
    body: typeof raw.body === 'string' ? raw.body : '',
    url,
    open: String(raw.state ?? 'open').toLowerCase() === 'open',
    ...(typeof raw.repository_url === 'string' ? { repoUrl: raw.repository_url } : {}),
  }
}

/** A list answer: one array, or (`--paginate --slurp`) an array of page arrays. */
function readIssueList(value: unknown, what: string): GhIssue[] {
  if (!Array.isArray(value)) throw new CswarmError('GH_ANSWER_SHAPE', `${what}: gh answered no list`)
  const flat = value.every(page => Array.isArray(page)) ? (value as unknown[][]).flat() : value
  return flat.map(item => readIssue(item, what))
}

function idOf(options: ImportOptions): string {
  const id = options.id ?? defaultMilestoneId(options.source)
  if (!MILESTONE_ID.test(id) || id.length > MILESTONE_ID_MAX_CHARS) throw new CswarmError('USAGE', `milestone id ${JSON.stringify(id)} must be kebab-case (a-z, 0-9, -), at most ${MILESTONE_ID_MAX_CHARS} chars`)
  return id
}

const sameList = (a: readonly unknown[], b: readonly unknown[]): boolean => JSON.stringify(a) === JSON.stringify(b)

function changedFields(prior: TicketRecord, next: TicketImport): string[] {
  const fields: string[] = []
  if (prior.title !== next.title) fields.push('title')
  if (prior.url !== next.url) fields.push('url')
  if (prior.body_path !== next.body_path) fields.push('body_path')
  if (!sameList(prior.acceptance, next.acceptance ?? [])) fields.push('acceptance')
  if (!sameList(prior.deps, next.deps ?? [])) fields.push('deps')
  if (prior.parent !== (next.parent ?? null)) fields.push('parent')
  if (prior.epic !== (next.epic ?? null)) fields.push('epic')
  if (JSON.stringify(prior.hints ?? null) !== JSON.stringify(next.hints ?? null)) fields.push('hints')
  return fields
}

/** Throws MILESTONE_IMPORT_ID_TAKEN when `<id>`'s path is not this import's to write (see the header). */
function assertImportable(repoRoot: string, id: string): void {
  const rel = `.swarm/milestones/${id}`
  const dir = join(repoRoot, ...rel.split('/'))
  const at = milestoneAt(dir)
  if (at === 'imported') return
  if (at === 'unreadable') throw new CswarmError('MILESTONE_IMPORT_ID_TAKEN', `${rel}/ could not be read: refusing to import into it; pick another milestone id with --id`)
  let tickets = true
  try {
    lstatSync(join(dir, 'tickets'))
  } catch {
    tickets = false
  }
  if (tickets) throw new CswarmError('MILESTONE_IMPORT_ID_TAKEN', `${rel}/tickets holds a mission's ticket store (no milestone log): importing would mix its bodies in; pick another milestone id with --id`)
}

function readStored(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Imports the source into milestone `<id>`'s ledger (created on the first import) and its ticket
 * store. Every gh query is a gh_read query (GET only); a failed one throws its gh_read code and
 * nothing is written. Throws ALREADY_RUNNING while another writer holds the milestone log, and
 * MILESTONE_IMPORT_ID_TAKEN (#198) for an id that holds a mission's ticket store or cannot be read.
 */
export async function importMilestone(options: ImportOptions): Promise<ImportReport> {
  const id = idOf(options)
  assertImportable(options.repoRoot, id)
  const repo = options.repo ?? (await resolveRepoSlug(options.repoRoot, options.exec, options.env ?? process.env))
  if (repo === undefined) throw new CswarmError('USAGE', 'the checkout has no GitHub remote: name the repository with --gh-repo <owner/name>')
  // A repo that is not owner/name is refused by the gh_read policy (GH_INVALID_REPO) before any query runs.
  const query = async (args: string[], what: string): Promise<unknown> => {
    const got = await runGhReadJson({
      repoRoot: options.repoRoot,
      args,
      repo,
      ...(options.ghUser === undefined ? {} : { ghUser: options.ghUser }),
      ...(options.exec === undefined ? {} : { exec: options.exec }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.maxAnswerBytes === undefined ? {} : { maxOutputBytes: options.maxAnswerBytes }),
    })
    if (!got.ok) throw new CswarmError(got.code, `${what}: ${got.message}`)
    return got.value
  }
  const fields = 'number,title,body,url,state'
  const source = options.source

  // 1. The source's issues: open ones for a milestone or a label, each named one for a list.
  let roots: GhIssue[]
  if (source.kind === 'issues') {
    if (source.numbers.length === 0 || !source.numbers.every(n => Number.isSafeInteger(n) && n > 0)) throw new CswarmError('USAGE', '--issues takes issue numbers, e.g. --issues 12,14')
    roots = []
    for (const n of [...new Set(source.numbers)].sort((a, b) => a - b)) roots.push(readIssue(await query(['issue', 'view', String(n), '--json', fields], `issue #${n}`), `issue #${n}`))
  } else {
    const flag = source.kind === 'milestone' ? '--milestone' : '--label'
    if (source.value.trim() === '') throw new CswarmError('USAGE', `${flag} needs a value`)
    roots = readIssueList(await query(['issue', 'list', flag, source.value, '--state', 'open', '--limit', String(ISSUE_LIST_LIMIT), '--json', fields], `${source.kind} ${source.value}`), `${source.kind} ${source.value}`)
    if (roots.length >= ISSUE_LIST_LIMIT) throw new CswarmError('GH_ANSWER_TOO_LARGE', `${source.kind} ${source.value} lists ${ISSUE_LIST_LIMIT} or more open issues; import it by label or issue list in parts`)
  }

  // 2. Sub-issues and blockers, breadth first: an open sub-issue joins the import and is walked in turn.
  const issues = new Map<number, GhIssue>()
  for (const issue of roots) issues.set(issue.number, issue)
  const parentOf = new Map<number, number>()
  const depsOf = new Map<number, number[]>()
  const external: ImportReport['external'] = []
  const ownRepo = (issue: GhIssue): boolean => issue.repoUrl === undefined || issue.repoUrl.toLowerCase().endsWith(`/repos/${repo.toLowerCase()}`)
  const queue = [...issues.keys()].sort((a, b) => a - b)
  for (let at = 0; at < queue.length; at++) {
    const n = queue[at] as number
    const children = readIssueList(await query(['api', '--paginate', '--slurp', `repos/{owner}/{repo}/issues/${n}/sub_issues`], `sub-issues of #${n}`), `sub-issues of #${n}`)
    for (const child of children.sort((a, b) => a.number - b.number)) {
      if (!ownRepo(child)) {
        if (child.open) external.push({ ticket: n, relation: 'sub_issue', url: child.url })
        continue
      }
      if (child.number === n) continue
      if (!parentOf.has(child.number)) parentOf.set(child.number, n)
      if (!issues.has(child.number) && child.open) {
        issues.set(child.number, child)
        queue.push(child.number)
      }
    }
    const blockers = readIssueList(await query(['api', '--paginate', '--slurp', `repos/{owner}/{repo}/issues/${n}/dependencies/blocked_by`], `blockers of #${n}`), `blockers of #${n}`)
    const deps = new Set<number>()
    for (const blocker of blockers) {
      if (!ownRepo(blocker)) {
        if (blocker.open) external.push({ ticket: n, relation: 'blocked_by', url: blocker.url })
        continue
      }
      if (blocker.open && blocker.number !== n) deps.add(blocker.number)
    }
    depsOf.set(n, [...deps].sort((a, b) => a - b))
  }

  // 3. The records: epic is the topmost imported ancestor.
  const epicOf = (n: number): number | null => {
    let top: number | null = null
    const seen = new Set<number>([n])
    for (let at = parentOf.get(n); at !== undefined && !seen.has(at); at = parentOf.get(at)) {
      seen.add(at)
      top = at
    }
    return top
  }
  const numbers = [...issues.keys()].sort((a, b) => a - b)
  const records = numbers.map(n => {
    const issue = issues.get(n) as GhIssue
    const body = scrubSecrets(issue.body).trim()
    const acceptance = acceptanceItems(body)
    const ticket: TicketImport = {
      number: n,
      title: issue.title,
      url: issue.url,
      body_path: ticketFileRel(id, n),
      acceptance,
      deps: depsOf.get(n) ?? [],
      parent: parentOf.get(n) ?? null,
      epic: epicOf(n),
      hints: ticketHints(body, acceptance),
    }
    return { ticket, body }
  })

  // 4. The ledger and the store: only what changed is written.
  const rel = `.swarm/milestones/${id}`
  assertImportable(options.repoRoot, id)
  const store = openMilestoneStore(join(options.repoRoot, ...rel.split('/')), { runId: `milestone-import-${id}`, ...(options.now === undefined ? {} : { now: options.now }) })
  try {
    if (store.state() === null) store.create(id, sourceTitle(source).slice(0, TITLE_MAX_CHARS))
    const report: ImportReport = { milestone: id, dir: rel, tickets: records.length, added: [], changed: [], unchanged: 0, unimported_deps: [], external, not_in_source: [] }
    for (const { ticket, body } of records) {
      const path = join(options.repoRoot, ...ticket.body_path.split('/'))
      const prior = store.ticket(ticket.number)
      const fields = prior === undefined ? [] : changedFields(prior, ticket)
      const bodyChanged = readStored(path) !== body
      if (prior !== undefined && fields.length === 0 && !bodyChanged) {
        report.unchanged++
        continue
      }
      // The body first: the ledger never points at a body that is not there (see the header).
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
      writeFileAtomic(path, body)
      store.importTicket(ticket)
      if (prior === undefined) report.added.push(ticket.number)
      else report.changed.push({ number: ticket.number, fields: bodyChanged ? [...fields, 'body'] : fields })
    }
    for (const { ticket } of records) for (const dep of ticket.deps ?? []) if (!issues.has(dep)) report.unimported_deps.push({ ticket: ticket.number, dep })
    const ledger = store.state()
    report.not_in_source = Object.values(ledger?.tickets ?? {})
      .map(ticket => ticket.number)
      .filter(n => !issues.has(n))
      .sort((a, b) => a - b)
    return report
  } finally {
    store.close()
  }
}
