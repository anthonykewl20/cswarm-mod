// v0.1.16 gh_read in Main Chat: one `cmd` string instead of a JSON argv (a short call line), and
// an answer whose first line says what came back (the host previews 3 lines of a tool result).
import { describe, expect, it } from 'vitest'

import { formatGhReadAnswer, ghArgsOf, ghQueryLabel, splitGhCommand } from '../shared/gh-format'
import { checkGhReadRequest } from '../shared/gh-policy'

describe('splitGhCommand: shell-style words, no shell', () => {
  it('splits on whitespace and honours quotes and escapes', () => {
    expect(splitGhCommand('issue list --milestone "Milestone 26" --state all')).toEqual({ ok: true, argv: ['issue', 'list', '--milestone', 'Milestone 26', '--state', 'all'] })
    expect(splitGhCommand(`api repos/o/r/issues --jq '.[] | "#\\(.number) \\(.title)"'`)).toEqual({ ok: true, argv: ['api', 'repos/o/r/issues', '--jq', '.[] | "#\\(.number) \\(.title)"'] })
    expect(splitGhCommand('search issues "say \\"hi\\"" a\\ b')).toEqual({ ok: true, argv: ['search', 'issues', 'say "hi"', 'a b'] })
    expect(splitGhCommand('gh pr view ""')).toEqual({ ok: true, argv: ['pr', 'view', ''] })
  })

  it('keeps newlines inside a quoted GraphQL document', () => {
    const got = splitGhCommand("api graphql -f query='query {\n  viewer { login }\n}'")
    expect(got).toEqual({ ok: true, argv: ['api', 'graphql', '-f', 'query=query {\n  viewer { login }\n}'] })
    expect(got.ok && checkGhReadRequest(got.argv).ok).toBe(true)
  })

  it('refuses unquoted shell syntax and unterminated quotes; never expands $', () => {
    for (const cmd of ['issue list | head', 'issue list; rm x', 'issue list && x', 'issue list > f', 'pr view $(id)', 'pr view `id`']) {
      expect(splitGhCommand(cmd).ok, cmd).toBe(false)
    }
    expect(splitGhCommand('issue list --search "x').ok).toBe(false)
    expect(splitGhCommand('   ').ok).toBe(false)
    expect(splitGhCommand('search issues "$HOME"')).toEqual({ ok: true, argv: ['search', 'issues', '$HOME'] })
  })

  it('ghArgsOf takes exactly one of cmd or args', () => {
    expect(ghArgsOf({ cmd: 'pr list' })).toEqual({ ok: true, argv: ['pr', 'list'] })
    expect(ghArgsOf({ args: ['pr', 'list'] })).toEqual({ ok: true, argv: ['pr', 'list'] })
    expect(ghArgsOf({ cmd: 'pr list', args: ['pr', 'list'] }).ok).toBe(false)
    expect(ghArgsOf({}).ok).toBe(false)
    expect(ghArgsOf({ cmd: 7 }).ok).toBe(false)
  })
})

describe('formatGhReadAnswer: the first line says what came back', () => {
  const issueList = ['issue', 'list', '--milestone', 'Milestone 26', '--json', 'number,title,state,labels,assignees', '-R', 'o/r']

  it('labels the query', () => {
    expect(ghQueryLabel(issueList)).toBe('issue list')
    expect(ghQueryLabel(['api', '--method', 'GET', 'repos/o/r/issues?milestone=26'])).toBe('api repos/o/r/issues')
    expect(ghQueryLabel(['api', 'graphql', '-f', 'query=query { viewer { login } }'])).toBe('api graphql')
  })

  it('an empty list or no output is 0 results, with the query and repo', () => {
    expect(formatGhReadAnswer('[]\n', { argv: issueList, repo: 'o/r' })).toBe('0 results · issue list · o/r')
    expect(formatGhReadAnswer('', { argv: ['pr', 'list'] })).toBe('0 results · pr list (gh printed nothing)')
  })

  it('a JSON list: a count with the state tally, then one row per item, names for labels and people', () => {
    const items = [
      { number: 3942, state: 'OPEN', title: 'Apex probe hygiene', labels: [{ id: 'L1', name: 'Health', color: 'fff' }], assignees: [{ login: 'tony' }] },
      { number: 3941, state: 'CLOSED', title: 'Apex parity', labels: [], assignees: [] },
    ]
    expect(formatGhReadAnswer(JSON.stringify(items, null, 2), { argv: issueList })).toBe(
      ['2 items · 1 open / 1 closed', '#3942  open  Apex probe hygiene · labels: Health · assignees: tony', '#3941  closed  Apex parity · labels: - · assignees: -'].join('\n'),
    )
    expect(formatGhReadAnswer('[{"number":7,"state":"MERGED","title":"x"}]', { argv: ['pr', 'list'] }).split('\n')[0]).toBe('1 item · 0 open / 0 closed / 1 merged')
    expect(formatGhReadAnswer('["a","b"]', { argv: ['label', 'list'] })).toBe('2 items\na\nb')
  })

  it('a small object is one line under its facts; a large one is one field per line', () => {
    const milestone = { title: 'Milestone 26', state: 'open', open_issues: 30, closed_issues: 0 }
    expect(formatGhReadAnswer(JSON.stringify(milestone, null, 2), { argv: ['api', 'repos/o/r/milestones/26'] })).toBe(
      `object · Milestone 26 · open · 30 open / 0 closed\n${JSON.stringify(milestone)}`,
    )
    const big = { full_name: 'o/r', description: 'x'.repeat(200), topics: ['a', 'b'] }
    expect(formatGhReadAnswer(JSON.stringify(big), { argv: ['repo', 'view'] })).toBe(`object · o/r\nfull_name: o/r\ndescription: ${'x'.repeat(200)}\ntopics: ["a","b"]`)
  })

  it("gh's TSV issue list becomes rows with a tally", () => {
    const tsv = '3942\tOPEN\tApex probe hygiene\tHealth, Apex\t2026-12-01T00:00:00Z\n3941\tOPEN\tApex parity\t\t2026-11-30T00:00:00Z\n'
    expect(formatGhReadAnswer(tsv, { argv: ['issue', 'list', '-R', 'o/r'] })).toBe(
      ['2 items · 2 open / 0 closed', '#3942  open  Apex probe hygiene · labels: Health, Apex · updated: 2026-12-01T00:00:00Z', '#3941  open  Apex parity · updated: 2026-11-30T00:00:00Z'].join('\n'),
    )
  })

  it('JSON lines from --jq are a list; plain text gets a line count only when long; truncated output stays text', () => {
    expect(formatGhReadAnswer('{"number":1,"title":"a"}\n{"number":2,"title":"b"}', { argv: ['api', 'repos/o/r/issues', '--jq', '.[]'] })).toBe('2 items\n#1  a\n#2  b')
    expect(formatGhReadAnswer('#1 a\n#2 b', { argv: ['api', 'repos/o/r/issues'] })).toBe('#1 a\n#2 b')
    const long = Array.from({ length: 30 }, (_, i) => `#${i} [open] t${i}`).join('\n')
    expect(formatGhReadAnswer(long, { argv: ['api', 'repos/o/r/issues', '--jq', 'x'] })).toBe(`30 lines · api repos/o/r/issues\n${long}`)
    const cut = '[{"number":1,\n… output truncated at 24 KB of 90 KB.\nmore\nlines'
    expect(formatGhReadAnswer(cut, { argv: ['issue', 'list'], truncated: true }).startsWith('4 lines · issue list\n[{"number":1,')).toBe(true)
  })
})
