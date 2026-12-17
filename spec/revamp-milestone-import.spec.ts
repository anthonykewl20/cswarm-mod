// v0.2 E8.2 (#73) · the GitHub import (design §3.5): a milestone, label or issue list becomes the
// milestone's ticket ledger, read-only through gh_read. Sub-issues become child tickets, blocked_by
// issues deps, bodies go whole to the ticket store, and a re-import is idempotent and names exactly
// the tickets that changed. gh is an injected runner over recorded answers: no network.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { checkGhReadRequest } from '../shared/gh-policy'
import { ErrorClass } from '../shared/errors'
import { main } from '../supervisor/cli'
import type { GhExec, GhExecResult } from '../supervisor/gh-read'
import { readEventLog } from '../supervisor/kernel/log'
import { REDACTED } from '../supervisor/scrub'
import { acceptanceItems, importMilestone, importSourceOf, ISSUE_LIST_LIMIT } from '../supervisor/milestone/import'
import type { ImportSource } from '../supervisor/milestone/import'
import { loadMilestone, openMilestoneStore } from '../supervisor/milestone/model'
import type { TicketRecord } from '../supervisor/milestone/model'
import { readTicketPage, ticketFileRel } from '../supervisor/preflight'
import { cleanupTemp, expectFailure, expectNames, forbidNetwork, tempDir, tempRepo } from './helpers'

beforeAll(forbidNetwork)
afterAll(cleanupTemp)
afterEach(() => {
  vi.restoreAllMocks()
})

type Fixture = {
  repo: string
  milestone: string
  issue_list: Record<string, unknown>[]
  sub_issues: Record<string, Record<string, unknown>[][]>
  blocked_by: Record<string, Record<string, unknown>[][]>
}

const RECORDED = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'milestone-import-gh.json'), 'utf8')) as Fixture

function fixture(): Fixture {
  return JSON.parse(JSON.stringify(RECORDED)) as Fixture
}

/**
 * A gh runner answering from the fixture; every argv it sees is kept. An unknown query exits 1, and
 * so does a list query asked without the flags that make its answer whole (REST: --paginate --slurp;
 * issue list: --state open --limit ISSUE_LIST_LIMIT). `remote`: what `git remote get-url origin` answers.
 */
function recordedGh(gh: Fixture, remote?: string): { exec: GhExec; calls: string[][] } {
  const calls: string[][] = []
  const answer = (value: unknown): GhExecResult => ({ code: 0, stdout: JSON.stringify(value), stderr: '' })
  const exec: GhExec = async (file, args) => {
    calls.push([file, ...args])
    if (file === 'git' && remote !== undefined && args.join(' ') === 'remote get-url origin') return { code: 0, stdout: `${remote}\n`, stderr: '' }
    if (file !== 'gh') return { code: 1, stdout: '', stderr: 'no git here' }
    const flagValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)
    const endpoint = args[args.length - 1] ?? ''
    const rest = new RegExp(`^repos/${gh.repo}/issues/(\\d+)/(sub_issues|dependencies/blocked_by)$`).exec(endpoint)
    if (args[0] === 'api' && rest !== null && args.includes('--paginate') && args.includes('--slurp')) {
      const table = rest[2] === 'sub_issues' ? gh.sub_issues : gh.blocked_by
      const pages = table[rest[1] as string]
      return pages === undefined ? { code: 1, stdout: '', stderr: 'HTTP 404' } : answer(pages)
    }
    if (args[0] === 'issue' && args[1] === 'list' && flagValue('--milestone') === gh.milestone && flagValue('--state') === 'open' && flagValue('--limit') === String(ISSUE_LIST_LIMIT)) return answer(gh.issue_list)
    if (args[0] === 'issue' && args[1] === 'view') {
      const issue = gh.issue_list.find(item => String(item.number) === args[2])
      return issue === undefined ? { code: 1, stdout: '', stderr: 'not found' } : answer(issue)
    }
    return { code: 1, stdout: '', stderr: `unrecorded query: ${args.join(' ')}` }
  }
  return { exec, calls }
}

function clock(): () => Date {
  let tick = 0
  return () => new Date(Date.UTC(2026, 11, 17, 0, 0, ++tick))
}

async function runImport(root: string, gh: Fixture, source: ImportSource = { kind: 'milestone', value: gh.milestone }, extra: { id?: string; repo?: string; maxAnswerBytes?: number } = {}) {
  const runner = recordedGh(gh)
  const report = await importMilestone({ repoRoot: root, repo: gh.repo, source, id: 'm1', exec: runner.exec, env: {}, now: clock(), ...extra })
  return { report, calls: runner.calls }
}

const sub = (n: number, title: string, body: string, state = 'open') => ({ number: n, title, body, html_url: `https://github.com/acme/widgets/issues/${n}`, repository_url: 'https://api.github.com/repos/acme/widgets', state })

describe('#73 import: recorded gh answers become the ticket DAG', () => {
  it('sub-issues become children (nested ones too), open blockers become deps, closed ones are dropped', async () => {
    const root = tempDir()
    const gh = fixture()
    const big = `${'x'.repeat(40_000)}\nThe big body must survive.`
    ;(gh.issue_list[0] as Record<string, unknown>).body = big
    const { report, calls } = await runImport(root, gh)

    expect(report.added).toEqual([71, 72, 73, 74, 80])
    expect(report.changed).toEqual([])
    const ledger = loadMilestone(join(root, '.swarm', 'milestones', 'm1'))
    const tickets = Object.values(ledger?.tickets ?? {})
    expect(tickets.map(t => [t.number, t.parent, t.epic, t.deps])).toEqual([
      [71, null, null, []],
      [72, 71, 71, []],
      [73, 71, 71, [72]],
      [74, 71, 71, [90]],
      [80, 74, 71, []],
    ])
    expect(tickets.every(t => t.status === 'PENDING')).toBe(true)
    // The closed sub-issue #75 is neither a ticket nor walked; the cross-repo links are reported, never numbered.
    expect(calls.some(call => call.some(arg => arg.includes('/issues/75/')))).toBe(false)
    expect(report.unimported_deps).toEqual([{ ticket: 74, dep: 90 }])
    expect(report.external.map(link => [link.ticket, link.relation])).toEqual([
      [73, 'blocked_by'],
      [74, 'sub_issue'],
    ])
    // Bodies go whole to the ticket store read_ticket pages through.
    expect(ledger?.tickets['71']?.body_path).toBe(ticketFileRel('m1', 71))
    expect(readFileSync(join(root, ticketFileRel('m1', 71)), 'utf8')).toBe(big)
    expect(readTicketPage(root, 'm1', 80)).toBe('Shows the batch.')
    expect(ledger?.tickets['73']?.acceptance).toEqual(['Children imported', 'Deps imported', 'The import must be idempotent.', 'Re-import should report changes.'])
  })

  it('every query is a gh_read query: REST calls run --method GET on the sub-issue and blocked_by endpoints', async () => {
    const { calls } = await runImport(tempDir(), fixture())
    const api = calls.filter(call => call[1] === 'api')
    expect(api.length).toBe(10)
    expect(api.every(call => call[2] === '--method' && call[3] === 'GET')).toBe(true)
    expect(calls.filter(call => call[1] === 'issue').map(call => call.slice(-2))).toEqual([['-R', 'acme/widgets']])
  })

  it('an issue list imports the named issues and walks them the same way', async () => {
    const { report } = await runImport(tempDir(), fixture(), { kind: 'issues', numbers: [73, 72] })
    expect(report.added).toEqual([72, 73])
    expect(report.unimported_deps).toEqual([])
  })
})

describe('#73 re-import is idempotent and names exactly what changed', () => {
  it('the same answers write no event and report 0 changed', async () => {
    const root = tempDir()
    await runImport(root, fixture())
    const dir = join(root, '.swarm', 'milestones', 'm1')
    const before = [...readEventLog(dir)].length
    const { report } = await runImport(root, fixture())
    expect(report.added).toEqual([])
    expect(report.changed).toEqual([])
    expect(report.unchanged).toBe(5)
    expect([...readEventLog(dir)].length).toBe(before)
  })

  it('an edited body reports that ticket alone, and rewrites its stored body', async () => {
    const root = tempDir()
    await runImport(root, fixture())
    const gh = fixture()
    ;(gh.sub_issues['74']?.[0]?.[0] as Record<string, unknown>).body = 'Shows the batch, sorted.'
    const { report } = await runImport(root, gh)
    expect(report.changed).toEqual([{ number: 80, fields: ['body'] }])
    expect(report.unchanged).toBe(4)
    expect(readTicketPage(root, 'm1', 80)).toBe('Shows the batch, sorted.')
  })

  it('a new blocked_by dep reports that ticket alone, and the ledger holds the dep', async () => {
    const root = tempDir()
    await runImport(root, fixture())
    const gh = fixture()
    gh.blocked_by['80'] = [[sub(73, 'GitHub import', '')]]
    const { report } = await runImport(root, gh)
    expect(report.changed).toEqual([{ number: 80, fields: ['deps'] }])
    expect(loadMilestone(join(root, '.swarm', 'milestones', 'm1'))?.tickets['80']?.deps).toEqual([73])
  })

  it('a ticket the source no longer lists is kept and reported, never deleted', async () => {
    const root = tempDir()
    await runImport(root, fixture())
    const gh = fixture()
    ;(gh.sub_issues['74']?.[0]?.[0] as Record<string, unknown>).state = 'closed'
    const { report } = await runImport(root, gh)
    expect(report.not_in_source).toEqual([80])
    expect(report.changed).toEqual([])
    expect(loadMilestone(join(root, '.swarm', 'milestones', 'm1'))?.tickets['80']?.number).toBe(80)
  })

  it('a changed title, acceptance line and parent report those fields, and the ledger holds the new values', async () => {
    const root = tempDir()
    await runImport(root, fixture())
    const gh = fixture()
    ;(gh.issue_list[1] as Record<string, unknown>).title = 'Ticket ledger'
    ;(gh.issue_list[2] as Record<string, unknown>).body = `${String(gh.issue_list[2]?.body)}\n- [ ] Report written`
    // #80 leaves #74's sub-issues and joins the milestone itself: no parent, no epic any more.
    gh.sub_issues['74'] = [[]]
    gh.issue_list.push({ number: 80, title: 'Batch preview', body: 'Shows the batch.', url: 'https://github.com/acme/widgets/issues/80', state: 'OPEN' })
    const { report } = await runImport(root, gh)
    expect(report.changed).toEqual([
      { number: 72, fields: ['title'] },
      { number: 73, fields: ['acceptance', 'hints', 'body'] },
      { number: 80, fields: ['parent', 'epic'] },
    ])
    const ledger = loadMilestone(join(root, '.swarm', 'milestones', 'm1'))
    expect(ledger?.tickets['72']?.title).toBe('Ticket ledger')
    expect(ledger?.tickets['73']?.acceptance.at(-1)).toBe('Report written')
    expect([ledger?.tickets['80']?.parent, ledger?.tickets['80']?.epic]).toEqual([null, null])
  })

  it('a gh answer that is not JSON fails GH_ANSWER_INVALID before anything is written', async () => {
    const root = tempDir()
    const exec: GhExec = async () => ({ code: 0, stdout: '[{"number": 1,', stderr: '' })
    await expectFailure(importMilestone({ repoRoot: root, repo: 'acme/widgets', source: { kind: 'label', value: 'bug' }, id: 'm1', exec, env: {} }), 'GH_ANSWER_INVALID', ErrorClass.TRANSIENT)
    expect(existsSync(join(root, '.swarm', 'milestones', 'm1'))).toBe(false)
  })
})

describe('#190 the import records batcher hints on each ticket', () => {
  it('records the files the body and acceptance items name, and a size, on the ticket event', async () => {
    const root = tempDir()
    const gh = fixture()
    ;(gh.issue_list[1] as Record<string, unknown>).body = 'Edit `src/ledger.ts` and src/replay.ts.\n- [ ] `src/ledger.ts` replays'
    await runImport(root, gh)
    const dir = join(root, '.swarm', 'milestones', 'm1')
    expect(loadMilestone(dir)?.tickets['72']?.hints).toEqual({ files: ['src/ledger.ts', 'src/replay.ts'], size: 3 })
    expect(loadMilestone(dir)?.tickets['80']?.hints).toEqual({ files: [], size: 1 })
    const event = [...readEventLog(dir)].find(item => item.kind === 'TICKET_IMPORTED' && (item.data as { number?: number }).number === 72)
    expect((event?.data as { hints?: unknown }).hints).toEqual({ files: ['src/ledger.ts', 'src/replay.ts'], size: 3 })
  })

  it('a ticket recorded with no hints (a pre-#190 ledger) gets them on re-import, reported as hints', async () => {
    const root = tempDir()
    await runImport(root, fixture())
    const dir = join(root, '.swarm', 'milestones', 'm1')
    const store = openMilestoneStore(dir, { runId: 'pre-190' })
    const { hints: _dropped, ...old } = store.ticket(72) as TicketRecord
    store.importTicket(old)
    store.close()
    expect(loadMilestone(dir)?.tickets['72']?.hints).toBeUndefined()
    const { report } = await runImport(root, fixture())
    expect(report.changed).toEqual([{ number: 72, fields: ['hints'] }])
    expect(loadMilestone(dir)?.tickets['72']?.hints).toEqual({ files: [], size: 2 })
  })
})

describe('#73 import refusals and secrets', () => {
  it('a body holding secrets imports, and the stored body holds the redaction, not the secret', async () => {
    const root = tempDir()
    const gh = fixture()
    const token = `gh${'p'}_${'A1b2'.repeat(9)}`
    ;(gh.issue_list[1] as Record<string, unknown>).body = `Set API_KEY="x" in .env\nUse ${token} here.\n-----BEGIN RSA PRIVATE KEY----- pasted`
    ;(gh.issue_list[2] as Record<string, unknown>).title = `Rotate ${token}`
    const { report } = await runImport(root, gh)
    expect(report.added).toContain(72)
    // Every string of the answer is scrubbed, not only bodies: a title never reaches the ledger with a token in it.
    expect(loadMilestone(join(root, '.swarm', 'milestones', 'm1'))?.tickets['73']?.title).toBe(`Rotate ${REDACTED}`)
    const stored = readFileSync(join(root, ticketFileRel('m1', 72)), 'utf8')
    expect(stored).toContain(REDACTED)
    expect(stored.includes(token) || stored.includes('API_KEY="x"')).toBe(false)
  })

  it('an answer over the cap is GH_ANSWER_TOO_LARGE, never parsed short', async () => {
    const root = tempDir()
    await expectFailure(runImport(root, fixture(), undefined, { maxAnswerBytes: 64 }), 'GH_ANSWER_TOO_LARGE', ErrorClass.PREREQUISITE)
    expect(existsSync(join(root, '.swarm'))).toBe(false)
  })

  it('a list of ISSUE_LIST_LIMIT issues may be cut, so it is refused GH_ANSWER_TOO_LARGE', async () => {
    const gh = fixture()
    gh.issue_list = Array.from({ length: ISSUE_LIST_LIMIT }, (_, i) => ({ number: 1000 + i, title: `T${i}`, body: '', url: `https://github.com/acme/widgets/issues/${1000 + i}`, state: 'OPEN' }))
    await expectFailure(runImport(tempDir(), gh), 'GH_ANSWER_TOO_LARGE', ErrorClass.PREREQUISITE)
  })

  it('an issue without a number, title or url is GH_ANSWER_SHAPE', async () => {
    const gh = fixture()
    delete (gh.issue_list[0] as Record<string, unknown>).url
    await expectFailure(runImport(tempDir(), gh), 'GH_ANSWER_SHAPE', ErrorClass.PREREQUISITE)
  })

  it('a milestone id that is not kebab-case is USAGE, and nothing is written', async () => {
    const root = tempDir()
    await expectFailure(runImport(join(root, 'repo'), fixture(), undefined, { id: '../x' }), 'USAGE', ErrorClass.PREREQUISITE)
    expect(readdirSync(root)).toEqual([])
  })

  it('a GitHub repo that is not owner/name is GH_INVALID_REPO, before any query', async () => {
    const runner = recordedGh(fixture())
    await expectFailure(importMilestone({ repoRoot: tempDir(), repo: 'a/b/c', source: { kind: 'label', value: 'bug' }, id: 'm1', exec: runner.exec, env: {} }), 'GH_INVALID_REPO', ErrorClass.PREREQUISITE)
    expect(runner.calls).toEqual([])
  })
})

describe('#73 acceptance items', () => {
  it('takes checkbox lines and must/should lines, once each, and skips headings, comments and code', () => {
    const body = [
      '# Must read',
      '- [ ] Alpha done',
      '1. [x] Beta done',
      '  + [ ]   Gamma   done  ',
      'Retries must stop.',
      '> * Caches SHOULD expire.',
      'Mustard is not a keyword.',
      '- [ ] Alpha done',
      '```',
      'code must not count',
      '```',
      '<!-- comments should not count -->',
      '- [] not a box',
    ].join('\n')
    expect(acceptanceItems(body)).toEqual(['Alpha done', 'Beta done', 'Gamma done', 'Retries must stop.', 'Caches SHOULD expire.'])
  })

  it('a body with neither has no items', () => {
    expect(acceptanceItems('Just context.\n\n## Notes\nNothing to check.')).toEqual([])
  })
})

describe('#73 read-only boundary', () => {
  it('the policy runs the sub-issue and blocked_by endpoints as GET', () => {
    for (const endpoint of ['repos/acme/widgets/issues/7/sub_issues', 'repos/acme/widgets/issues/7/dependencies/blocked_by']) {
      const check = checkGhReadRequest(['api', '--paginate', '--slurp', endpoint])
      expect(check.ok && check.argv.slice(0, 3)).toEqual(['api', '--method', 'GET'])
    }
  })

  it('the policy refuses writes to them: another method, or a body', () => {
    const endpoint = 'repos/acme/widgets/issues/7/sub_issues'
    const codeOf = (args: string[]) => {
      const check = checkGhReadRequest(args)
      return check.ok ? 'ALLOWED' : check.code
    }
    expect(codeOf(['api', '-X', 'POST', endpoint])).toBe('GH_API_METHOD')
    expect(codeOf(['api', '-XDELETE', 'repos/acme/widgets/issues/7/dependencies/blocked_by/3'])).toBe('GH_API_METHOD')
    expect(codeOf(['api', '--method=PATCH', endpoint])).toBe('GH_API_METHOD')
    expect(codeOf(['api', endpoint, '-f', 'sub_issue_id=9'])).toBe('GH_API_BODY')
    expect(codeOf(['api', 'repos/acme/widgets/issues/7/dependencies/blocked_by', '-F', 'issue_id=3'])).toBe('GH_API_BODY')
  })
})

describe('#73 CLI', () => {
  const cli = async (args: string[], exec?: GhExec) => {
    let out = ''
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => ((out += chunk), true)) as never)
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never)
    const code = await main(args, exec === undefined ? {} : { ghExec: exec })
    return { code, json: JSON.parse(out.trim().split('\n').at(-1) as string) as Record<string, unknown> }
  }

  it('milestone import --repo <checkout> resolves the GitHub repo from the remote and imports', async () => {
    const repo = tempRepo()
    const runner = recordedGh(fixture(), 'git@github.com:acme/widgets.git')
    const run = await cli(['milestone', 'import', '--repo', repo.root, '--milestone', 'v1', '--id', 'm1'], runner.exec)
    expect([run.code, run.json.ok, run.json.added]).toEqual([0, true, [71, 72, 73, 74, 80]])
    expect(existsSync(join(repo.root, ticketFileRel('m1', 80)))).toBe(true)
  })

  it('two sources, or an unknown milestone subcommand, are USAGE', async () => {
    const repo = tempRepo()
    const codeOf = (run: { code: number; json: Record<string, unknown> }) => [run.code, (run.json.error as { code?: string } | undefined)?.code]
    expect(codeOf(await cli(['milestone', 'import', '--repo', repo.root, '--milestone', 'v1', '--label', 'bug']))).toEqual([2, 'USAGE'])
    const other = await cli(['milestone', 'export', '--repo', repo.root])
    expect(codeOf(other)).toEqual([2, 'USAGE'])
    expectNames(String((other.json.error as { message?: string }).message), 'export')
  })
})

describe('#73 CLI source', () => {
  it('takes exactly one of --milestone, --label or --issues', async () => {
    expect(importSourceOf('v1', undefined, undefined)).toEqual({ kind: 'milestone', value: 'v1' })
    expect(importSourceOf(undefined, 'bug', undefined)).toEqual({ kind: 'label', value: 'bug' })
    expect(importSourceOf(undefined, undefined, '12, #14')).toEqual({ kind: 'issues', numbers: [12, 14] })
    await expectFailure(() => importSourceOf('v1', 'bug', undefined), 'USAGE', ErrorClass.PREREQUISITE)
    await expectFailure(() => importSourceOf(undefined, undefined, undefined), 'USAGE', ErrorClass.PREREQUISITE)
    await expectFailure(() => importSourceOf(undefined, undefined, '12,x'), 'USAGE', ErrorClass.PREREQUISITE)
  })
})
