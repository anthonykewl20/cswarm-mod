// v0.1.16 DevOps and GitHub (failing-first):
//   2. gh_read: the full read-only GitHub surface (REST GET forced, GraphQL documents lexed so only
//      queries pass), remote and SSH-alias repo resolution, multi-account tokens kept out of output,
//      scope / account hints, CI log compaction; Opus-only in the swarm (workers keep their prefix);
//   3. the hidden github-devops skill, preloaded for DevOps/GitHub scope only, and measured exactly in
//      a worker's turn-1 context (tier-prompts.ts adds 0 static tokens);
//   4. the $0 workflow and supply-chain auditor (DEVOPS-01..08) in verify, review and the CLI.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  GH_READ_OUTPUT_MAX_BYTES,
  capGhOutput,
  checkGhReadRequest,
  compactRunLog,
  graphqlOperations,
  missingScopeHint,
  multiAccountHint,
  parseGhAccounts,
  remoteSlug,
  withRepo,
} from '../shared/gh-policy'
import type { GhReadRequest } from '../shared/gh-policy'
import { validateBudgetReceipt } from '../shared/schemas'
import type { ReviewPacket, TaskPacket } from '../shared/schemas'
import { SKILL_MAX_LINES, scanPromptAudit, scanSkillMd } from '../supervisor/code-review-check'
import { GITHUB_DEVOPS, GITHUB_DEVOPS_SPEC, isDevOpsOrGitHubScope } from '../supervisor/devops-skill'
import { checkDevopsTools } from '../supervisor/doctor'
import { runGhRead } from '../supervisor/gh-read'
import type { GhExec } from '../supervisor/gh-read'
import { measureTask } from '../supervisor/measure-task'
import { buildOrchestratorPrompt, buildOpusReviewerPrompt, buildSonnetCoderPrompt, loadInjectedFiles } from '../supervisor/prompts'
import { loadPolicy } from '../supervisor/support'
import { applyWorkflowAuditOverrides } from '../supervisor/swarm-engine'
import { TIER_SYSTEM_PROMPTS, TIER_TOOLS } from '../supervisor/tier-prompts'
import { ROLE_TOOLS } from '../supervisor/transport'
import { auditDevopsFiles, auditDevopsText, formatAuditDigest, optionalLinters, parseYaml, repoPinsShas } from '../supervisor/workflow-audit'
import { VERIFY_MODELS_SPEC, verifyModelBlockForTask } from '../supervisor/verify-model-skill'
import { anchorOf, cand, missionOf, repoWith } from './engine-fixtures'
import { PLUGIN_ROOT, cleanupTemp, forbidNetwork, runCli, tempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const CLI = join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs')
const ok = (args: unknown, user?: unknown, repo?: unknown) => {
  const check = checkGhReadRequest(args, user, repo)
  if (!check.ok) throw new Error(`${JSON.stringify(args)} refused: ${check.code} ${check.message}`)
  return check
}
const code = (args: unknown, user?: unknown, repo?: unknown) => {
  const check = checkGhReadRequest(args, user, repo)
  return check.ok ? 'OK' : check.code
}
const gql = (query: string, ...extra: string[]) => ['api', 'graphql', '-f', `query=${query}`, ...extra]

// ---------------------------------------------------------------------------------------------
// 2. gh_read policy

describe('gh_read policy: the read-only GitHub surface', () => {
  it('runs every read verb as given', () => {
    for (const args of [
      ['issue', 'list', '--milestone', 'Milestone 26', '--state', 'all', '--json', 'number,title,labels'],
      ['issue', 'view', '412', '--comments'],
      ['issue', 'status'],
      ['pr', 'list'],
      ['pr', 'view', '7'],
      ['pr', 'status'],
      ['pr', 'checks', '7'],
      ['pr', 'diff', '7'],
      ['run', 'list', '--workflow', 'ci.yml', '--limit', '5'],
      ['run', 'view', '123', '--log-failed'],
      ['run', 'view', '123', '--job', '456', '--log'],
      ['run', 'view', '123', '--json', 'jobs', '--jq', '.jobs[].name'],
      ['workflow', 'list'],
      ['workflow', 'view', 'ci.yml', '--yaml'],
      ['release', 'list'],
      ['release', 'view', 'v1.0.0'],
      ['repo', 'view', 'mightybox-io/mightybox'],
      ['repo', 'autolink', 'list'],
      ['repo', 'autolink', 'view', '1'],
      ['repo', 'deploy-key', 'list'],
      ['ruleset', 'list'],
      ['ruleset', 'view', '42'],
      ['ruleset', 'check', 'development'],
      ['project', 'list', '--owner', 'mightybox-io'],
      ['project', 'view', '3', '--owner', 'mightybox-io'],
      ['project', 'field-list', '3', '--owner', 'mightybox-io'],
      ['project', 'item-list', '3', '--owner', 'mightybox-io'],
      ['cache', 'list'],
      ['attestation', 'verify', 'dist/app.tgz', '--repo', 'o/r'],
      ['attestation', 'trusted-root'],
      ['label', 'list'],
      ['variable', 'list'],
      ['variable', 'get', 'NODE_VERSION'],
      ['secret', 'list'],
      ['search', 'issues', 'milestone:"Milestone 26"'],
      ['search', 'prs', 'is:open'],
      ['search', 'commits', 'fix'],
      ['search', 'code', 'useAuth'],
      ['search', 'repos', 'mightybox'],
      ['status'],
      ['status', '--org', 'mightybox-io'],
    ]) {
      expect(ok(args).argv, args.join(' ')).toEqual(args)
    }
  })

  it('refuses credentials, settings, writes, interactive flags and whole-run log archives', () => {
    for (const blocked of ['auth', 'config', 'alias', 'extension', 'gist', 'codespace', 'ssh-key', 'gpg-key']) expect(code([blocked, 'list']), blocked).toBe('GH_BLOCKED_COMMAND')
    for (const args of [
      ['issue', 'create', '--title', 'x'],
      ['issue', 'close', '1'],
      ['issue', 'edit', '1', '--add-label', 'bug'],
      ['pr', 'create'],
      ['pr', 'merge', '7', '--auto'],
      ['pr', 'review', '7', '--approve'],
      ['run', 'rerun', '1'],
      ['run', 'cancel', '1'],
      ['run', 'download', '1'],
      ['workflow', 'run', 'deploy.yml'],
      ['workflow', 'enable', 'ci.yml'],
      ['release', 'create', 'v2'],
      ['repo', 'delete', 'o/r'],
      ['repo', 'edit', '--visibility', 'public'],
      ['repo', 'autolink', 'create', 'X-', 'https://x/<num>'],
      ['repo', 'deploy-key', 'add', 'k.pub'],
      ['ruleset', 'create'],
      ['project', 'item-add', '3'],
      ['project', 'delete', '3'],
      ['cache', 'delete', '--all'],
      ['variable', 'set', 'X', '--body', '1'],
      ['variable', 'delete', 'X'],
      ['secret', 'set', 'TOKEN'],
      ['secret', 'delete', 'TOKEN'],
      ['label', 'create', 'x'],
      ['status', 'now'],
      ['issue'],
    ]) {
      expect(code(args), args.join(' ')).toBe('GH_WRITE_VERB')
    }
    expect(code(['browse'])).toBe('GH_UNSUPPORTED_COMMAND')
    expect(code(['org', 'list'])).toBe('GH_UNSUPPORTED_COMMAND')
    expect(code([])).toBe('GH_EMPTY_ARGS')
    expect(code(['issue', 7])).toBe('GH_INVALID_ARGS')
    expect(code(['issue', 'list\nrm -rf /'])).toBe('GH_INVALID_ARGS')
    expect(code(['--repo', 'o/r', 'issue', 'list'])).toBe('GH_INVALID_ARGS')
    for (const flag of ['--web', '-w', '--watch']) expect(code(['pr', 'checks', '7', flag]), flag).toBe('GH_INTERACTIVE_FLAG')
    expect(code(['run', 'view', '123', '--log'])).toBe('GH_RUN_LOG_ARCHIVE')
    expect(code(['issue', 'list'], '$(whoami)')).toBe('GH_INVALID_USER')
    expect(code(['issue', 'list'], undefined, 'not a repo')).toBe('GH_INVALID_REPO')
    expect(ok(['issue', 'list'], 'mightybox-bot', 'mightybox-io/mightybox')).toMatchObject({ ghUser: 'mightybox-bot', repo: 'mightybox-io/mightybox' })
  })

  it('REST api is GET at the protocol level: --method GET forced; other methods and body flags refused', () => {
    expect(ok(['api', 'repos/{owner}/{repo}/rules/branches/development', '--jq', '.[].type']).argv).toEqual(['api', '--method', 'GET', '--jq', '.[].type', 'repos/{owner}/{repo}/rules/branches/development'])
    for (const endpoint of ['repos/o/r/branches/main/protection', 'repos/o/r/environments', 'repos/o/r/issues/12/sub_issues', 'repos/o/r/code-scanning/alerts', 'repos/o/r/dependabot/alerts', 'repos/o/r/secret-scanning/alerts', 'repos/o/r/git/ref/tags/v1.0.0']) {
      expect(ok(['api', endpoint, '--paginate', '--slurp']).argv[0], endpoint).toBe('api')
    }
    expect(ok(['api', '-X', 'get', 'user']).argv).toEqual(['api', '--method', 'GET', 'user'])
    expect(ok(['api', '-H', 'Accept: application/vnd.github+json', 'rate_limit']).kind).toBe('rest')
    for (const method of [['-X', 'POST'], ['--method', 'patch'], ['--method=DELETE'], ['-XPUT']]) expect(code(['api', ...method, 'repos/o/r/issues']), method.join(' ')).toBe('GH_API_METHOD')
    for (const body of [['-f', 'title=x'], ['-F', 'n=1'], ['--field', 'a=b'], ['--raw-field', 'a=b'], ['--input', 'body.json'], ['--field=a=b'], ['-ftitle=x']]) {
      expect(code(['api', 'repos/o/r/issues', ...body]), body.join(' ')).toBe('GH_API_BODY')
    }
    expect(code(['api', '-H', 'X-HTTP-Method-Override: DELETE', 'repos/o/r'])).toBe('GH_API_FLAG')
    expect(code(['api', '--verbose', 'user'])).toBe('GH_API_FLAG')
    expect(code(['api', 'https://evil.example/x'])).toBe('GH_API_ARGS')
    expect(code(['api'])).toBe('GH_API_ARGS')
  })

  it('GraphQL: a lexer passes query documents only (Projects v2, sub-issues, review threads), never a mutation or subscription', () => {
    const projects = 'query($endCursor: String) { organization(login: "mightybox-io") { projectV2(number: 3) { items(first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { id } } } } }'
    expect(ok(gql(projects, '--paginate', '--jq', '.data')).argv).toEqual(['api', 'graphql', '-f', `query=${projects}`, '--paginate', '--jq', '.data'])
    expect(ok(gql(projects)).kind).toBe('graphql')
    expect(ok(gql('{ viewer { login } }')).argv).not.toContain('--method')
    expect(ok(gql('query { repository(owner: "o", name: "r") { issue(number: 1) { subIssues(first: 50) { nodes { number } } parent { number } } } }')).ok).toBe(true)
    expect(ok(gql('query Q($n: Int!) { repository(owner: "o", name: "r") { pullRequest(number: $n) { reviewThreads(first: 50) { nodes { isResolved } } } } }', '-F', 'n=7')).ok).toBe(true)
    expect(ok(gql('query { repository(owner: "o", name: "r") { mergeQueue(branch: "main") { entries(first: 10) { nodes { position } } } } }')).ok).toBe(true)
    // Keywords inside strings, block strings and comments are not operations.
    expect(ok(gql('query { search(query: "mutation { x }", type: ISSUE, first: 5) { issueCount } } # mutation here')).ok).toBe(true)
    expect(ok(gql('query { search(query: """subscription mutation""", type: ISSUE, first: 1) { issueCount } }')).ok).toBe(true)
    expect(code(gql('mutation { deleteIssue(input: {issueId: "x"}) { clientMutationId } }'))).toBe('GH_GRAPHQL_MUTATION')
    expect(code(gql('query A { viewer { login } } mutation B { addStar(input: {starrableId: "x"}) { clientMutationId } }'))).toBe('GH_GRAPHQL_MUTATION')
    expect(code(gql('subscription { x }'))).toBe('GH_GRAPHQL_MUTATION')
    expect(code(gql('fragment F on User { login }'))).toBe('GH_GRAPHQL_NO_QUERY')
    expect(code(gql('query { viewer { login }'))).toBe('GH_GRAPHQL_INVALID')
    expect(code(['api', 'graphql'])).toBe('GH_GRAPHQL_NO_QUERY')
    expect(code(['api', 'graphql', '--input', 'q.json'])).toBe('GH_API_BODY')
    expect(code(['api', 'graphql', '-F', 'query=@q.graphql'])).toBe('GH_API_BODY')
    expect(code([...gql('{ viewer { login } }'), '-f', 'query={ x }'])).toBe('GH_GRAPHQL_AMBIGUOUS')
    expect(code([...gql('{ viewer { login } }'), '-X', 'POST'])).toBe('GH_API_METHOD')
    expect(graphqlOperations('query A { a } query B { b } fragment F on X { y } { c }')).toEqual({ queries: 2, mutations: 0, subscriptions: 0, fragments: 1, shorthand: 1, balanced: true })
  })

  it('resolves owner/repo from https, ssh:// and scp remotes, custom SSH host aliases included', () => {
    expect(remoteSlug('git@github-work:mightybox-io/mightybox.git')).toBe('mightybox-io/mightybox')
    expect(remoteSlug('git@github.com:o/r.git')).toBe('o/r')
    expect(remoteSlug('ssh://git@github.com/o/r.git')).toBe('o/r')
    expect(remoteSlug('https://github.com/o/r')).toBe('o/r')
    expect(remoteSlug('https://x-access-token:abc@github.com/o/r.git')).toBe('o/r')
    expect(remoteSlug('git@gitlab.com:o/r.git')).toBeUndefined()
    expect(remoteSlug('/srv/git/r.git')).toBeUndefined()
    const req = (argv: string[]): GhReadRequest => ({ argv, kind: argv[0] === 'api' ? 'rest' : 'command' })
    expect(withRepo(req(['issue', 'list']), 'o/r')).toEqual(['issue', 'list', '-R', 'o/r'])
    expect(withRepo(req(['issue', 'list', '-R', 'x/y']), 'o/r')).toEqual(['issue', 'list', '-R', 'x/y'])
    expect(withRepo(req(['repo', 'view']), 'o/r')).toEqual(['repo', 'view', 'o/r'])
    expect(withRepo(req(['repo', 'view', '--json', 'name']), 'o/r')).toEqual(['repo', 'view', 'o/r', '--json', 'name'])
    expect(withRepo(req(['api', '--method', 'GET', 'repos/{owner}/{repo}/milestones']), 'o/r')).toEqual(['api', '--method', 'GET', 'repos/o/r/milestones'])
    expect(withRepo(req(['search', 'issues', 'x']), 'o/r')).toEqual(['search', 'issues', 'x'])
    expect(withRepo(req(['issue', 'list']), undefined)).toEqual(['issue', 'list'])
  })

  it('caps output at 24 KB, compacts CI logs around failures, and names the missing scope or other accounts', () => {
    const capped = capGhOutput(`${'x'.repeat(99)}\n`.repeat(400))
    expect(capped.truncated).toBe(true)
    expect(new TextEncoder().encode(capped.text.slice(0, capped.text.lastIndexOf('\n'))).length).toBeLessThanOrEqual(GH_READ_OUTPUT_MAX_BYTES)
    expect(capped.text).toMatch(/… output truncated at 24 KB of 39 KB\. Narrow the query/)
    const log = [...Array.from({ length: 3_000 }, (_, i) => `build\tstep ${i}: ok`), '##[error]Process completed with exit code 1.', 'test/a.spec.ts FAILED: expected 2, got 3', ...Array.from({ length: 50 }, (_, i) => `teardown ${i}`)].join('\n')
    const compact = compactRunLog(log)
    expect(compact.length).toBeLessThan(log.length / 4)
    expect(compact).toContain('##[error]Process completed with exit code 1.')
    expect(compact).toContain('test/a.spec.ts FAILED')
    expect(compact).toMatch(/… \d+ log lines elided …/)
    expect(compactRunLog('short log\n')).toBe('short log\n')
    expect(parseGhAccounts('  ✓ Logged in to github.com account anthonykewl20 (keyring)\n  - Token: gho_***\n  ✓ Logged in to github.com account mightybox-bot (keyring)')).toEqual(['anthonykewl20', 'mightybox-bot'])
    expect(multiAccountHint(['a', 'b'])).toBe('Hint: multiple gh accounts detected (a, b); retry gh_read with gh_user if needed.')
    expect(missingScopeHint(['project', 'item-list', '3'])).toContain('read:project')
    expect(missingScopeHint(['api', '--method', 'GET', 'repos/o/r/code-scanning/alerts'])).toContain('security_events')
    expect(missingScopeHint(['issue', 'list'])).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------------------------
// 2. runGhRead: execFile, token isolation, repo resolution

describe('runGhRead (supervisor/gh-read.ts)', () => {
  const TOKEN = `gho_${'A1b2C3d4'.repeat(5)}`
  type Call = { file: string; args: string[]; env: Record<string, string | undefined> }
  const fake = (answer: (call: Call) => { code: number | null; stdout?: string; stderr?: string; error?: 'ENOENT' | 'TIMEOUT' }) => {
    const calls: Call[] = []
    const exec: GhExec = async (file, args, options) => {
      const call = { file, args: [...args], env: { ...options.env } }
      calls.push(call)
      const out = answer(call)
      return { code: out.code, stdout: out.stdout ?? '', stderr: out.stderr ?? '', ...(out.error === undefined ? {} : { error: out.error }) }
    }
    return { calls, exec }
  }
  const noRemotes = (call: Call) => (call.file === 'git' ? { code: 2, stderr: 'No such remote' } : undefined)

  it('gh_user: the token comes from gh auth token --user, reaches only the query env, and is never returned', async () => {
    const { calls, exec } = fake(call => noRemotes(call) ?? (call.args[0] === 'auth' ? { code: 0, stdout: `${TOKEN}\n` } : { code: 0, stdout: `#412 Fix checkout\nleaked: ${TOKEN}\nsk-ant-${'z'.repeat(30)}\n` }))
    const result = await runGhRead({ repoRoot: '/repo', args: ['issue', 'list', '--milestone', '26'], ghUser: 'mightybox-bot', exec, env: { PATH: '/bin', GH_TOKEN: 'parent-token-xxxxxxxxxxxx' } })
    const gh = calls.filter(call => call.file === 'gh')
    expect(gh.map(call => call.args)).toEqual([['auth', 'token', '--user', 'mightybox-bot'], ['issue', 'list', '--milestone', '26']])
    expect(gh[0]?.env.GH_TOKEN).toBeUndefined()
    expect(gh[1]?.env.GH_TOKEN).toBe(TOKEN)
    expect(gh[1]?.env.GH_PROMPT_DISABLED).toBe('1')
    expect(result.ok).toBe(true)
    expect(JSON.stringify(result)).not.toContain(TOKEN)
    expect(JSON.stringify(result)).not.toContain('sk-ant-')
    if (result.ok) expect(result.output).toContain('<REDACTED_SECRET>')
    const unknown = fake(call => noRemotes(call) ?? { code: 1, stderr: 'no oauth token found for github.com account ghost' })
    expect(await runGhRead({ repoRoot: '/repo', args: ['issue', 'list'], ghUser: 'ghost', exec: unknown.exec, env: {} })).toMatchObject({ ok: false, code: 'GH_USER_UNKNOWN' })
    expect(unknown.calls.filter(call => call.file === 'gh')).toHaveLength(1)
  })

  it('adds -R owner/repo from the upstream or origin remote, SSH host alias normalized, and fills {owner}/{repo} in api', async () => {
    const { calls, exec } = fake(call => {
      if (call.file === 'git') return call.args.includes('upstream') ? { code: 2, stderr: 'No such remote' } : { code: 0, stdout: 'git@github-work:mightybox-io/mightybox.git\n' }
      return { code: 0, stdout: '[]' }
    })
    const listed = await runGhRead({ repoRoot: '/repo', args: ['issue', 'list', '--milestone', '26'], exec, env: {} })
    expect(listed).toMatchObject({ ok: true, repo: 'mightybox-io/mightybox', argv: ['issue', 'list', '--milestone', '26', '-R', 'mightybox-io/mightybox'] })
    await runGhRead({ repoRoot: '/repo', args: ['api', 'repos/{owner}/{repo}/rules/branches/development'], exec, env: {} })
    expect(calls.filter(call => call.file === 'gh').pop()?.args).toEqual(['api', '--method', 'GET', 'repos/mightybox-io/mightybox/rules/branches/development'])
    const explicit = fake(() => ({ code: 0, stdout: 'ok' }))
    await runGhRead({ repoRoot: '/repo', args: ['pr', 'list'], repo: 'other/repo', exec: explicit.exec, env: {} })
    expect(explicit.calls.map(call => [call.file, ...call.args])).toEqual([['gh', 'pr', 'list', '-R', 'other/repo']])
  })

  it('a 404 without gh_user adds the scope hint and the multi-account hint (logins only)', async () => {
    const { calls, exec } = fake(call => {
      if (call.file === 'git') return { code: 2 }
      if (call.args[0] === 'auth') return { code: 0, stderr: `  ✓ Logged in to github.com account anthonykewl20 (keyring)\n  - Token: ${TOKEN}\n  ✓ Logged in to github.com account mightybox-bot (keyring)\n` }
      return { code: 1, stderr: "GraphQL: Could not resolve to a ProjectV2 with the number 3. (organization.projectV2)\nHTTP 404" }
    })
    const result = await runGhRead({ repoRoot: '/repo', args: ['project', 'item-list', '3', '--owner', 'mightybox-io'], exec, env: {} })
    expect(calls.filter(call => call.file === 'gh').map(call => call.args.join(' '))).toEqual(['project item-list 3 --owner mightybox-io', 'auth status'])
    expect(result).toMatchObject({ ok: false, code: 'GH_EXIT_1' })
    if (result.ok) return
    expect(result.hint).toContain('read:project')
    expect(result.hint).toContain('multiple gh accounts detected (anthonykewl20, mightybox-bot)')
    expect(JSON.stringify(result)).not.toContain(TOKEN)
  })

  it('refused requests and a missing gh never run a query; long CI logs come back compacted', async () => {
    const refused = fake(() => ({ code: 0 }))
    for (const args of [['pr', 'merge', '7'], ['api', '-X', 'POST', 'repos/o/r/issues'], ['api', 'repos/o/r/issues', '-f', 'title=x'], gql('mutation { x }')]) {
      expect((await runGhRead({ repoRoot: '/repo', args, exec: refused.exec, env: {} })).ok, args.join(' ')).toBe(false)
    }
    expect(refused.calls).toHaveLength(0)
    const missing = fake(call => (call.file === 'git' ? { code: 2 } : { code: null, error: 'ENOENT' }))
    expect(await runGhRead({ repoRoot: '/repo', args: ['issue', 'list'], exec: missing.exec, env: {} })).toMatchObject({ ok: false, code: 'GH_NOT_FOUND' })
    const log = [...Array.from({ length: 2_000 }, (_, i) => `step ${i} ok ${'.'.repeat(30)}`), 'Error: Cannot find module "./x"'].join('\n')
    const ci = fake(call => (call.file === 'git' ? { code: 2 } : { code: 0, stdout: log }))
    const result = await runGhRead({ repoRoot: '/repo', args: ['run', 'view', '9', '--log-failed'], exec: ci.exec, env: {} })
    expect(result).toMatchObject({ ok: true, truncated: false })
    if (result.ok) expect(result.output).toContain('Error: Cannot find module')
  })

  it('supervisor-cli gh-read enforces read-only before gh: REST POST and -f, a GraphQL mutation and a write verb all exit 1', { timeout: 30_000 }, async () => {
    for (const [args, expected] of [
      [['issue', 'create', '--title', 'x'], 'GH_WRITE_VERB'],
      [['api', '-X', 'POST', 'repos/o/r/issues'], 'GH_API_METHOD'],
      [['api', 'repos/o/r/issues', '-f', 'title=x'], 'GH_API_BODY'],
      [gql('mutation { deleteRepository(input: {repositoryId: "x"}) { clientMutationId } }'), 'GH_GRAPHQL_MUTATION'],
    ] as const) {
      const run = await runCli(CLI, ['gh-read', '--repo', PLUGIN_ROOT, '--args-json', JSON.stringify(args)], PLUGIN_ROOT)
      expect(run.code, expected).toBe(1)
      expect(run.json, expected).toMatchObject({ ok: false, code: expected })
    }
  })
})

// ---------------------------------------------------------------------------------------------
// 4. The $0 workflow and supply-chain auditor

const HARDENED = `name: ci
on:
  pull_request:
  push:
    branches: [main]
  merge_group:
permissions: {}
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  test:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          persist-credentials: false
      - uses: pnpm/action-setup@a7487c7e89a18df4991f7f222e4898a00d66ddda # v4.1.0
      - name: Greet
        env:
          TITLE: \${{ github.event.pull_request.title }}
        run: |
          echo "PR: $TITLE"
          echo "number \${{ github.event.issue.number }}"
      - if: github.event_name == 'push' &&
          github.ref == 'refs/heads/main'
        run: npm test
`

const INSECURE = `name: triage
on:
  pull_request_target:
  issue_comment:
  release:
    types: [published]
concurrency:
  group: rel
  cancel-in-progress: true
jobs:
  greet:
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ github.event.issue.title }}"
      - uses: actions/github-script@v7
        with:
          script: |
            core.info('\${{ github.event.comment.body }}')
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.pull_request.head.sha }}
      - uses: some-org/some-action@main
      - uses: other/tool@v2
  publish:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    environment: production
    permissions:
      id-token: write
    steps:
      - uses: actions/cache@v4
        with:
          path: ~/.npm
          key: npm
`

describe('workflow audit (supervisor/workflow-audit.ts): DEVOPS-01..08', () => {
  const rules = (text: string, file = '.github/workflows/x.yml', options: { touched?: boolean; pinsShas?: boolean } = {}) =>
    auditDevopsText(file, text, options).map(item => `${item.severity}:${item.rule}`)

  it('parses the YAML subset workflows use: maps, sequences of maps, block scalars, flow lists, folded plain scalars', () => {
    const root = parseYaml(HARDENED) as { kind: 'map'; entries: { key: string; value: { kind: string } }[] }
    expect(root.entries.map(entry => entry.key)).toEqual(['name', 'on', 'permissions', 'concurrency', 'jobs'])
    const jobs = root.entries.find(entry => entry.key === 'jobs')?.value as { kind: 'map'; entries: { key: string; value: { kind: 'map'; entries: { key: string; value: { kind: string; items?: unknown[] } }[] } }[] }
    const steps = jobs.entries[0]?.value.entries.find(entry => entry.key === 'steps')?.value
    expect(steps?.kind).toBe('seq')
    expect(steps?.items).toHaveLength(4)
    expect(JSON.stringify(steps)).toContain('echo \\"PR: $TITLE\\"\\necho')
    expect(JSON.stringify(steps)).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'")
  })

  it('a hardened workflow has no findings', () => {
    expect(auditDevopsText('.github/workflows/ci.yml', HARDENED, { touched: true, pinsShas: true })).toEqual([])
  })

  it('catches injection, untrusted checkout, missing permissions, mutable refs, timeouts, cancelled deploys and cache poisoning', () => {
    const found = auditDevopsText('.github/workflows/triage.yml', INSECURE, { touched: true, pinsShas: false })
    const by = (rule: string) => found.filter(item => item.rule === rule)
    expect(by('DEVOPS-01').map(item => item.message)).toEqual([
      expect.stringContaining('github.event.issue.title'),
      expect.stringContaining('github.event.comment.body'),
    ])
    expect(by('DEVOPS-01').every(item => item.severity === 'blocking')).toBe(true)
    expect(by('DEVOPS-02')).toMatchObject([{ severity: 'blocking', message: expect.stringContaining('untrusted PR head') }])
    expect(by('DEVOPS-03')).toMatchObject([{ severity: 'blocking', message: expect.stringContaining('greet') }])
    expect(by('DEVOPS-04').map(item => `${item.severity}:${item.message.slice(0, 40)}`)).toEqual([
      'blocking:`uses: some-org/some-action@main` follow',
      'warning:`uses: other/tool@v2` is a movable tag; ',
    ])
    expect(by('DEVOPS-05')).toMatchObject([{ severity: 'blocking', message: expect.stringContaining('"greet"') }])
    expect(by('DEVOPS-06').length).toBeGreaterThanOrEqual(1)
    expect(by('DEVOPS-07').map(item => item.message)).toEqual(expect.arrayContaining([expect.stringContaining('cache poisoning'), expect.stringContaining('persist-credentials: false')]))
    // With SHA pinning already in the repo, a tag ref blocks too.
    expect(rules(INSECURE, '.github/workflows/triage.yml', { pinsShas: true })).toContain('blocking:DEVOPS-04')
    expect(rules(INSECURE, '.github/workflows/triage.yml', { pinsShas: true }).filter(rule => rule === 'blocking:DEVOPS-04')).toHaveLength(2)
  })

  it('untouched files report DEVOPS-03/05 as warnings; a cswarm-waive comment downgrades its rule', () => {
    const bare = 'on: push\njobs:\n  build:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: make\n'
    expect(rules(bare).sort()).toEqual(['blocking:DEVOPS-03', 'blocking:DEVOPS-05'])
    expect(rules(bare, '.github/workflows/x.yml', { touched: false }).sort()).toEqual(['warning:DEVOPS-03', 'warning:DEVOPS-05'])
    const waived = auditDevopsText('.github/workflows/x.yml', `# cswarm-waive: DEVOPS-03 legacy workflow, tracked in #12\n${bare}`)
    expect(waived.find(item => item.rule === 'DEVOPS-03')).toMatchObject({ severity: 'warning', message: expect.stringMatching(/\(waived\)$/) })
  })

  it('DEVOPS-08: malformed YAML, a workflow without on:/jobs:, a bad dependabot.yml and bad CODEOWNERS owners', () => {
    expect(rules('on: push\njobs:\n\tbuild: {}\n')).toEqual(['blocking:DEVOPS-08'])
    expect(rules('on: push\njobs:\n  build:\n    runs-on: x\n      steps: []\n')).toEqual(['blocking:DEVOPS-08'])
    expect(rules('on: push\nname: "unterminated\njobs: {}\n')).toEqual(['blocking:DEVOPS-08'])
    expect(rules('on: push\non: pull_request\njobs: {}\n')).toEqual(['blocking:DEVOPS-08'])
    expect(rules('name: x\njobs:\n  a:\n    runs-on: x\n    timeout-minutes: 5\n    steps: []\npermissions: {}\n')).toEqual(['blocking:DEVOPS-08'])
    expect(rules('on: push\npermissions: {}\n')).toEqual(['blocking:DEVOPS-08'])
    const dependabot = 'version: 2\nupdates:\n  - package-ecosystem: npm\n    directory: /\n    schedule:\n      interval: weekly\n  - package-ecosystem: npmm\n    directory: /\n    schedule:\n      interval: hourly\n'
    expect(rules(dependabot, '.github/dependabot.yml')).toEqual(['blocking:DEVOPS-08', 'blocking:DEVOPS-08'])
    expect(rules('version: 2\nupdates:\n  - package-ecosystem: github-actions\n    directory: /\n    schedule:\n      interval: weekly\n', '.github/dependabot.yml')).toEqual([])
    expect(rules('# owners\n*       @mightybox-io/platform\n/docs/  docs@mightybox.io @alice\n/api/   alice\n', '.github/CODEOWNERS')).toEqual(['blocking:DEVOPS-08'])
    expect(rules('src/app.ts', 'src/app.ts')).toEqual([])
  })

  it('audits a repo on disk, detects SHA pinning, digests the findings, and never needs actionlint or zizmor', async () => {
    const repo = tempRepo()
    repo.write('.github/workflows/ci.yml', HARDENED)
    repo.write('.github/workflows/triage.yml', INSECURE)
    repo.write('.github/CODEOWNERS', '* @mightybox-io/platform\n')
    repo.commit('workflows')
    expect(repoPinsShas(repo.root)).toBe(true)
    const report = auditDevopsFiles(repo.root, undefined, { touched: false, linters: false })
    expect(report.files).toEqual(['.github/CODEOWNERS', '.github/workflows/ci.yml', '.github/workflows/triage.yml'])
    expect(report.blocking).toBeGreaterThanOrEqual(5)
    const digest = formatAuditDigest(report, 5)
    expect(digest.split('\n')[0]).toMatch(/^WORKFLOW_AUDIT: \d+ blocking, \d+ warning\(s\) in 3 file\(s\)$/)
    expect(digest.split('\n')[1]).toMatch(/^- BLOCK DEVOPS-0\d \.github\/workflows\/triage\.yml:\d+ /)
    expect(optionalLinters('')).toEqual({ actionlint: false, zizmor: false, gh: false })
    expect(checkDevopsTools(repo.root, '')).toMatchObject({ id: 'devops_tools', status: 'PASS', detail: expect.stringMatching(/^gh no · actionlint no · zizmor no \(optional\) · audit: 3 file\(s\), \d+ blocking$/) })

    const json = await runCli(CLI, ['audit-workflows', '--repo', repo.root, '--json', '--no-linters'], repo.root)
    expect(json.code).toBe(1)
    expect((json.json.findings as { rule: string }[]).map(item => item.rule)).toEqual(expect.arrayContaining(['DEVOPS-01', 'DEVOPS-02']))
    const text = await runCli(CLI, ['audit-workflows', '--repo', repo.root, '--files-json', '[".github/workflows/ci.yml"]', '--no-linters'], repo.root)
    expect(text.code).toBe(0)
    expect(text.stdout).toBe('WORKFLOW_AUDIT: 0 blocking, 0 warning(s) in 1 file(s)\n')
  })

  it('blocking findings fail the review on the standards axis with one fix per finding', () => {
    const repo = tempRepo()
    repo.write('.github/workflows/triage.yml', INSECURE)
    const audit = auditDevopsFiles(repo.root, ['.github/workflows/triage.yml'], { linters: false })
    const pass: ReviewPacket = { verdict: 'PASS', spec_verdict: 'PASS', standards_verdict: 'PASS', standards_findings: [], outcome_matrix: [], invariant_matrix: [], proof_matrix: [], fixes: [], summary: 'ok' }
    const forced = applyWorkflowAuditOverrides(pass, audit)
    expect(forced).toMatchObject({ verdict: 'FAIL', standards_verdict: 'FAIL', spec_verdict: 'PASS' })
    expect(forced.standards_findings).toHaveLength(audit.blocking)
    expect(forced.fixes[0]).toMatchObject({ outcome_id: 'STD-1', file: '.github/workflows/triage.yml' })
    expect(applyWorkflowAuditOverrides(pass, undefined)).toBe(pass)
  })
})

// ---------------------------------------------------------------------------------------------
// 3. The github-devops skill: hidden, scoped, measured

describe('github-devops skill: hidden, preloaded for DevOps scope only, measured exactly', () => {
  it('is a hidden supervisor-only skill of at most 54 lines that passes the prompt audit', () => {
    const text = readFileSync(join(PLUGIN_ROOT, 'skills', 'github-devops', 'SKILL.md'), 'utf8')
    expect(text.replace(/\n$/, '').split('\n').length).toBeLessThanOrEqual(54)
    expect(text.replace(/\n$/, '').split('\n').length).toBeLessThan(SKILL_MAX_LINES)
    expect(text).toContain('disable-model-invocation: true')
    expect(text).toContain('user-invocable: false')
    expect(scanSkillMd('skills/github-devops/SKILL.md', text)).toEqual([])
    expect(scanPromptAudit('skills/github-devops/SKILL.md', text)).toEqual([])
    for (const needle of ['merge_group', 'permissions: {}', 'id-token: write', 'persist-credentials: false', 'pull_request_target', 'timeout-minutes', 'cancel-in-progress', 'first: 100, after: $endCursor', '--log-failed']) expect(text, needle).toContain(needle)
    expect(GITHUB_DEVOPS.startsWith('<github-devops>\n# GitHub and production DevOps')).toBe(true)
  })

  it('matches DevOps and GitHub paths and goals only', () => {
    for (const path of ['.github/workflows/ci.yml', '.github/CODEOWNERS', 'Dockerfile', 'docker/Dockerfile.prod', 'Containerfile', 'docker-compose.yaml', 'deploy/compose.prod.yml', 'Makefile', '.goreleaser.yaml', 'actions/setup/action.yml', 'scripts/safe-merge', 'scripts/deploy-prod.sh', 'scripts/release.mjs', 'scripts/ci.sh', '.github/workflows/ci.yml:1-20']) {
      expect(isDevOpsOrGitHubScope([path]), path).toBe(true)
    }
    for (const path of ['src/app.ts', 'scripts/specific.ts', 'docs/merge-notes.md', 'web/src/compose.ts']) expect(isDevOpsOrGitHubScope([path]), path).toBe(false)
    expect(isDevOpsOrGitHubScope(['src'], 'Add a GitHub Actions workflow for Playwright')).toBe(true)
    expect(isDevOpsOrGitHubScope(['src'], 'Harden the release pipeline')).toBe(true)
    expect(isDevOpsOrGitHubScope(['src'], 'Fix the login form validation')).toBe(false)
  })

  it('a DevOps task carries the skill in its turn-1 context, measured to the byte in the receipt; others do not', async () => {
    const repo = repoWith({ '.github/workflows/ci.yml': HARDENED, 'src/a.ts': 'export const a = 1\n' })
    const devopsCand = cand('T1', { edit_targets: ['.github/workflows/ci.yml'], verify_cmd: 'true' })
    const receipt = await measureTask({ manifest: devopsCand, repo: repo.root, offlineFallback: true })
    const piece = receipt.largest_first_breakdown.find(item => item.kind === 'devops_skill')
    const bytes = new TextEncoder().encode(GITHUB_DEVOPS).length
    expect(piece).toEqual({ kind: 'devops_skill', spec: GITHUB_DEVOPS_SPEC, bytes, tokens: Math.ceil(bytes / 2) })
    expect(receipt.verdict).toBe('ADMIT')
    expect(validateBudgetReceipt(receipt, loadPolicy().policy).ok).toBe(true)
    const plain = await measureTask({ manifest: cand('T2', { edit_targets: ['src/a.ts'], verify_cmd: 'true' }), repo: repo.root, offlineFallback: true, verificationOn: false })
    expect(plain.largest_first_breakdown.some(item => item.kind === 'devops_skill')).toBe(false)
    expect(receipt.injected_bytes - plain.injected_bytes).toBeGreaterThanOrEqual(bytes)
    // v0.1.16: a source task carries the verify-models block while verification is on, counted to the byte.
    const modelled = await measureTask({ manifest: cand('T2', { edit_targets: ['src/a.ts'], verify_cmd: 'true' }), repo: repo.root, offlineFallback: true })
    const verifyBytes = new TextEncoder().encode(verifyModelBlockForTask({ tier: 'sonnet', edit_targets: ['src/a.ts'] })).length
    expect(verifyBytes).toBeGreaterThan(500)
    expect(modelled.largest_first_breakdown.find(item => item.kind === 'verify_models_skill')).toEqual({ kind: 'verify_models_skill', spec: VERIFY_MODELS_SPEC, bytes: verifyBytes, tokens: Math.ceil(verifyBytes / 2) })
    expect(modelled.injected_bytes - plain.injected_bytes).toBe(verifyBytes)
    expect(validateBudgetReceipt(modelled, loadPolicy().policy).ok).toBe(true)

    // Exact mode counts the block with count_tokens like any injected file.
    const fetchImpl = async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { system?: string; messages: { content: string }[] }
      return { status: 200, json: async () => ({ input_tokens: body.system !== undefined ? 1_000 : (body.messages[0]?.content.includes('<github-devops>') ? 777 : 11) }) }
    }
    const exact = await measureTask({ manifest: devopsCand, repo: repo.root, apiKey: 'sk-test-not-real', fetchImpl: fetchImpl as never })
    expect(exact.measurement_mode).toBe('exact_count_tokens')
    expect(exact.largest_first_breakdown.find(item => item.kind === 'devops_skill')?.tokens).toBe(777)

    const head = repo.git('rev-parse', 'HEAD')
    const task = { ...devopsCand, worker_id: 'w1-T1', worktree: '.swarm/wt/w1-T1', receipt_hash: 'f'.repeat(64) } as TaskPacket
    const mission = missionOf(anchorOf(['OC-1'], []))
    const prompt = buildSonnetCoderPrompt({ mission, task, files: loadInjectedFiles(repo.root, head, task) })
    expect(prompt.userMessage).toContain(`<cswarm-task tier="sonnet">`)
    expect(prompt.userMessage.split(GITHUB_DEVOPS)).toHaveLength(2)
    expect(prompt.systemPrompt).toBe(TIER_SYSTEM_PROMPTS.sonnet)
    const other = { ...cand('T2', { edit_targets: ['src/a.ts'] }), worker_id: 'w1-T2', worktree: '.swarm/wt/w1-T2', receipt_hash: 'f'.repeat(64) } as TaskPacket
    expect(buildSonnetCoderPrompt({ mission, task: other, files: loadInjectedFiles(repo.root, head, other) }).userMessage).not.toContain('<github-devops>')
  })

  it('the orchestrator and reviewer get it for a DevOps mission only; workers keep their static prefix and tools', () => {
    const anchor = anchorOf(['OC-1'], [])
    const devops = missionOf(anchor, { goal: 'Add a GitHub Actions CI workflow with a merge queue', scope: ['.github/workflows'] })
    const plain = missionOf(anchor)
    const orch = (mission: typeof plain) => buildOrchestratorPrompt({ mission, anchor, base_commit: 'a'.repeat(40), staging_head: 'b'.repeat(40), mode: { kind: 'INITIAL' } }).userMessage
    expect(orch(devops)).toContain(GITHUB_DEVOPS.trimEnd())
    expect(orch(plain)).not.toContain('<github-devops>')
    const review = (mission: typeof plain, edits: string[]) =>
      buildOpusReviewerPrompt({
        mission,
        anchor,
        wave: { wave_number: 1, review_cycle: 1, tasks: [{ ...cand('T1', { edit_targets: edits }), worker_id: 'w', worktree: 'w', receipt_hash: 'f'.repeat(64) } as TaskPacket], required_ids: ['OC-1'] },
        proofs: [],
        staging_branch: 'swarm/x',
        base_commit: 'a'.repeat(40),
        wave_base_head: 'a'.repeat(40),
        current_wave_diff: '',
        cumulative_diff: '',
        workflow_audit: 'WORKFLOW_AUDIT: 1 blocking, 0 warning(s) in 1 file(s)\n- BLOCK DEVOPS-05 .github/workflows/ci.yml:12 job "x" has no timeout-minutes:',
      }).userMessage
    expect(review(plain, ['.github/workflows/ci.yml'])).toContain('<github-devops>')
    expect(review(plain, ['.github/workflows/ci.yml'])).toContain('WORKFLOW_AUDIT: 1 blocking')
    expect(review(plain, ['src/a.ts'])).not.toContain('<github-devops>')
    // Workers: no gh_read, no devops text in the cached static prefix; tier-prompts.ts never mentions it.
    expect(ROLE_TOOLS.opus_orchestrator).toContain('gh_read')
    expect(ROLE_TOOLS.opus_reviewer).toContain('gh_read')
    expect(ROLE_TOOLS.sonnet_coder).not.toContain('gh_read')
    expect(ROLE_TOOLS.haiku_grunt).not.toContain('gh_read')
    expect(TIER_TOOLS.sonnet.map(tool => tool.name)).not.toContain('mcp__cswarm-tools__gh_read')
    expect(TIER_SYSTEM_PROMPTS.sonnet).not.toContain('github-devops')
    expect(readFileSync(join(PLUGIN_ROOT, 'supervisor', 'tier-prompts.ts'), 'utf8')).not.toMatch(/devops|gh_read/i)
  })
})

