// v0.1.16 Pre-Proposal Readiness Gate (failing-first): "simulate an unattended /approve before
// staging a plan". In a real-project dry run Main Chat staged 30 tickets at once with a guessed
// 17-file scope ("only a starting point... workers will touch more files"), an unprobed
// scripts/run-e2e.sh and scripts/safe-merge in worker verify, and a post-plan caveat ("If either is
// unavailable, workers should report the ticket as unvalidated"). The gate refuses each of those
// mechanically ($0, no model call) before PENDING_APPROVAL is written:
//   PREFLIGHT_UNRESOLVED_REQUIREMENTS, PREFLIGHT_HEDGED_PLAN, PREFLIGHT_SCOPE_INVALID,
//   PREFLIGHT_BATCH_TOO_LARGE, PREFLIGHT_OUT_OF_SANDBOX (was HOST_DELIVERY_IN_WORKER),
//   PREFLIGHT_VERIFY_INVALID (absorbed ENV_UNPROBED); the hermetic bridge adds UNRESOLVED_TICKETS;
// Main Chat's routing context carries the pre-plan /approve checklist; the pane says
// `Draft set aside · <id>` (fits 64 cols) and the Plan Preview shows an `Env` line.
import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { flatMissionToPacket } from '../shared/flat-mission'
import { ENV_VERIFIED_MAX, PREFLIGHT_MAX_FILES, UNTRACKED_ENV_NOTE, formatPreflightRefusal, preflightAdvisories, preflightPlanOf, preflightText } from '../shared/preflight'
import { outOfSandbox } from '../shared/task-audit'
import { PANE_TEXT_WIDTH, ROUTING_POLICY, formatProposalStaged, initialUiState, paneFrameLines, planPreviewOf, reduceUiState } from '../shared/ui-state'
import type { SwarmUiState } from '../shared/ui-state'
import { SKILL_MAX_LINES } from '../supervisor/code-review-check'
import { commandSegments, preflightMission, splitWords } from '../supervisor/preflight'
import { PLUGIN_ROOT, cleanupTemp, fastestOf, forbidNetwork, runCli, tempRepo } from './helpers'
import type { TempRepo } from './helpers'

beforeAll(() => forbidNetwork())
afterAll(() => cleanupTemp())

const CLI = join(PLUGIN_ROOT, 'dist', 'supervisor-cli.mjs')
const read = (path: string) => readFileSync(join(PLUGIN_ROOT, path), 'utf8')
const codesOf = (result: { failures: Array<{ code: string }> }) => [...new Set(result.failures.map(failure => failure.code))]

/** A small app repo shaped like the dry run's: package.json scripts, scripts/, app/ and tests/. */
function appRepo(): TempRepo {
  const repo = tempRepo({ commit: false })
  repo.write('package.json', JSON.stringify({ name: 'app', scripts: { test: 'vitest run', lint: 'eslint .' } }))
  repo.write('composer.json', JSON.stringify({ scripts: { analyse: 'phpstan analyse' } }))
  repo.write('app/Health/Check.php', '<?php\n')
  repo.write('app/Health/Registry.php', '<?php\n')
  repo.write('tests/Feature/HealthTest.php', '<?php\n')
  repo.write('scripts/safe-merge', '#!/bin/sh\nexit 0\n')
  repo.write('scripts/run-e2e.sh', '#!/bin/sh\nexit 0\n')
  repo.write('node_modules/.bin/vitest', '#!/bin/sh\nexit 0\n')
  // composer from the repo's own vendor/bin, so the spec does not depend on a global install.
  repo.write('vendor/bin/composer', '#!/bin/sh\nexit 0\n')
  chmodSync(join(repo.root, 'vendor', 'bin', 'composer'), 0o755)
  chmodSync(join(repo.root, 'scripts', 'safe-merge'), 0o755)
  chmodSync(join(repo.root, 'node_modules', '.bin', 'vitest'), 0o755)
  repo.write('.gitignore', 'node_modules/\nvendor/\n.env\n')
  repo.commit('init')
  return repo
}

const ready = (extra: Record<string, unknown> = {}) => ({
  id: 'health-checks-batch-1',
  goal: 'Add a database health check to the health registry',
  files: ['app/Health/Check.php', 'app/Health/Registry.php', 'tests/Feature/HealthTest.php'],
  checks: ['GET /health reports the database check', 'A down database reports 503'],
  verify: ['npm test'],
  ...extra,
})

// ---------------------------------------------------------------------------------------------
// The four Milestone-26 failure modes

describe('the four dry-run failure modes are refused before anything is staged', () => {
  // v0.2 #30 (D4): hedging is a heuristic, so it is staged with advisory notes, not refused.
  it('hedged: "starting point" scope guesses and an "if unavailable ... report as unvalidated" fallback are advisories', () => {
    const repo = appRepo()
    const result = preflightMission(
      repo.root,
      ready({
        goal: 'Make health checks prod-ready; files are only a starting point, workers will touch more files',
        checks: ['Health checks pass on the local target; if unavailable, report the ticket as unvalidated'],
      }),
    )
    expect(result.ok).toBe(true)
    expect(codesOf(result)).toEqual([])
    expect(result.summary.notes.map(note => note.split(':')[0])).toEqual(['Advisory PREFLIGHT_HEDGED_PLAN', 'Advisory PREFLIGHT_HEDGED_PLAN'])
    const details = result.summary.notes.join('\n')
    for (const label of ['starting point', 'if unavailable']) expect(details).toContain(label)
  })

  it('a 17-file batch is too large without allow_large_scope (and fine with it)', () => {
    const repo = appRepo()
    const files = Array.from({ length: 17 }, (_, index) => `app/Health/Check${index}.php`)
    const big = preflightMission(repo.root, ready({ files }))
    expect(codesOf(big)).toEqual(['PREFLIGHT_BATCH_TOO_LARGE'])
    expect(big.failures[0]?.detail).toBe(`17 files in one mission (cap ${PREFLIGHT_MAX_FILES} without allow_large_scope: true)`)
    expect(preflightMission(repo.root, ready({ files, allow_large_scope: true })).ok).toBe(true)
    expect(preflightMission(repo.root, ready({ files: files.slice(0, 12) })).ok).toBe(true)
  })

  it('scripts/safe-merge (and gh / git push) in worker verify or checks is out of the worker sandbox', () => {
    const repo = appRepo()
    const result = preflightMission(repo.root, ready({ verify: ['npm test', 'scripts/safe-merge'], checks: ['A PR is opened with gh pr create'] }))
    expect(codesOf(result)).toEqual(['PREFLIGHT_OUT_OF_SANDBOX'])
    expect(result.failures.map(failure => failure.detail)).toEqual([
      'verify[1] needs safe-merge, which a worker\'s isolated worktree does not have: "scripts/safe-merge"',
      'checks[0] needs gh, which a worker\'s isolated worktree does not have: "A PR is opened with gh pr create"',
    ])
    // Workers have no gh at all (hermetic bridge): reads like `gh pr view` are out of sandbox too.
    for (const cmd of ['git push origin HEAD', 'gh pr merge 12 --squash', 'gh issue close 4', 'GH PR CREATE --fill', 'gh pr view 3']) expect(outOfSandbox(cmd), cmd).toBeDefined()
    for (const cmd of ['npm test', 'git status', 'git diff HEAD~1']) expect(outOfSandbox(cmd), cmd).toBeUndefined()
  })

  it('an unprobed scripts/run-e2e.sh needs env_verified; a 1-line probe summary lets it through', () => {
    const repo = appRepo()
    const unprobed = preflightMission(repo.root, ready({ verify: ['npm test', 'bash scripts/run-e2e.sh'] }))
    expect(codesOf(unprobed)).toEqual(['PREFLIGHT_VERIFY_INVALID'])
    expect(unprobed.failures[0]?.detail).toBe('verify "bash scripts/run-e2e.sh" needs a local Docker/E2E/network target, and env_verified is missing')
    const probed = preflightMission(repo.root, ready({ verify: ['npm test', 'bash scripts/run-e2e.sh'], env_verified: 'Probed: Docker up on :3000; Playwright local target exited 0' }))
    expect(probed.ok).toBe(true)
    expect(probed.summary.env_verified).toBe('Probed: Docker up on :3000; Playwright local target exited 0')
    const long = preflightMission(repo.root, ready({ verify: ['bash scripts/run-e2e.sh'], env_verified: 'x'.repeat(ENV_VERIFIED_MAX + 1) }))
    expect(codesOf(long)).toEqual(['PREFLIGHT_VERIFY_INVALID'])
  })

  it('the refusal names the codes, one bullet per problem, and what to do next', () => {
    const refusal = formatPreflightRefusal([
      { code: 'PREFLIGHT_HEDGED_PLAN', detail: 'goal says "starting point": "x"' },
      { code: 'PREFLIGHT_VERIFY_INVALID', detail: 'verify "playwright test" needs a local Docker/E2E/network target, and env_verified is missing' },
    ])
    // Pre-wrapped at word boundaries within 88 columns (hermetic bridge); unwrap to compare the text.
    expect(refusal.headline.replace(/\n {2}/g, ' ')).toBe('propose_mission refused: PREFLIGHT_HEDGED_PLAN, PREFLIGHT_VERIFY_INVALID (nothing was staged).')
    expect(refusal.details[0]).toBe('PREFLIGHT_HEDGED_PLAN: goal says "starting point": "x"')
    expect(refusal.details.join('\n')).toContain('AskUserQuestion')
    expect(refusal.details.join('\n').replace(/\n {2}/g, ' ')).toContain('A Docker/Playwright/E2E/network verify also needs env_verified (one line on what you probed)')
  })
})

// ---------------------------------------------------------------------------------------------
// The text rules (pure; the Mod runs them too)

describe('text rules: open questions and hedging', () => {
  const plan = preflightPlanOf(ready())

  it('a ready plan passes', () => {
    expect(preflightText(plan)).toEqual([])
  })

  it('legacy open_questions are unresolved requirements', () => {
    const legacy = flatMissionToPacket(ready())
    if (!legacy.ok) throw new Error(legacy.errors.join('; '))
    const failures = preflightText(preflightPlanOf({ mission: { ...legacy.mission, open_questions: ['Local Docker or live DEV over VPN?'] } }))
    expect(failures.map(failure => failure.code)).toEqual(['PREFLIGHT_UNRESOLVED_REQUIREMENTS'])
    expect(failures[0]?.detail).toContain('open question')
  })

  it.each([
    ['goal', 'Wire every health check (starting point only)'],
    ['goal', 'Refactor health checks; touch more files if needed'],
    ['goal', 'Add health checks, with additional files as needed'],
    ['checks', 'Registry covers db, cache, queue, etc.'],
    ['checks', 'Timeout value TBD'],
    ['checks', 'TODO: decide the 503 body'],
    ['checks', 'Runs on DEV if blocked by VPN fall back to local'],
    ['checks', 'E2E passes if Docker is up'],
    ['checks', 'Health page loads if VPN connects'],
    ['checks', 'E2E suite runs when available'],
    ['checks', 'Mark as unvalidated when the stack is down'],
    ['guards', 'Skip verification if the stack is down'],
    ['checks', 'Live check passes; if either is unavailable, workers report it'],
  ])('%s %j is hedged (an advisory since v0.2 #30, not a refusal)', (field, text) => {
    const hedged = { ...plan, [field]: field === 'goal' ? text : [text] } as typeof plan
    expect(preflightAdvisories(hedged).map(failure => failure.code)).toContain('PREFLIGHT_HEDGED_PLAN')
    expect(preflightText(hedged).map(failure => failure.code)).not.toContain('PREFLIGHT_HEDGED_PLAN')
  })

  it('plain words that only look similar are not hedging', () => {
    for (const check of ['Remove the TODO comments in Registry.php', 'Health checks report unavailable services as down', 'GET /health is available without auth', 'Errors are logged as needed by ops']) {
      expect(preflightText({ ...plan, checks: [check] }), check).toEqual([])
      expect(preflightAdvisories({ ...plan, checks: [check] }), check).toEqual([])
    }
  })

  it('empty files, directories, globs and ellipses are not a scope', () => {
    expect(preflightText({ ...plan, files: [] }).map(failure => failure.code)).toEqual(['PREFLIGHT_SCOPE_INVALID'])
    for (const file of ['app/Health/*.php', 'app/**', 'app/Health/Check?.php', 'app/[ab].php', 'app/Health/...', 'app/Health/']) {
      expect(preflightText({ ...plan, files: [file] }).map(failure => failure.code), file).toEqual(['PREFLIGHT_SCOPE_INVALID'])
    }
  })
})

// ---------------------------------------------------------------------------------------------
// Disk rules: files, executables, package scripts, script paths, .env

describe('disk rules', () => {
  it('reports existing vs. greenfield files and refuses directories and typoed paths', () => {
    const repo = appRepo()
    const ok = preflightMission(repo.root, ready({ files: ['app/Health/Check.php', 'app/Health/Db.php', 'app/Probes/Queue.php', 'docs/health/a.md', 'docs/health/b.md'] }))
    expect(ok.ok).toBe(true)
    expect(ok.summary.existing).toEqual(['app/Health/Check.php'])
    expect(ok.summary.greenfield).toEqual(['app/Health/Db.php', 'app/Probes/Queue.php', 'docs/health/a.md', 'docs/health/b.md'])
    expect(ok.summary.missing).toEqual([])

    const bad = preflightMission(repo.root, ready({ files: ['app/Health', 'ap/Health/Check.php'] }))
    expect(codesOf(bad)).toEqual(['PREFLIGHT_SCOPE_INVALID'])
    expect(bad.failures.map(failure => failure.detail)).toEqual([
      'files[0] "app/Health" is a directory; list the files in it the workers will edit',
      'files[1] "ap/Health/Check.php" does not exist and its directory ap/Health/ does not either (a typo? inspect the tree, or list the other files of the new ap/ too)',
    ])
    expect(bad.summary.missing).toEqual(['ap/Health/Check.php'])
  })

  it('verify executables must be on PATH or in a repo .bin; package scripts must exist', () => {
    const repo = appRepo()
    const verdicts = (verify: string[]) => preflightMission(repo.root, ready({ verify })).failures.map(failure => failure.detail)
    expect(verdicts(['npm test', 'npm run lint', 'vitest run', 'node -e "process.exit(0)"', 'composer analyse', 'composer run-script analyse'])).toEqual([])
    expect(verdicts(['npm run test:unit'])).toEqual(['verify[0] "npm run test:unit": package.json has no "test:unit" script (scripts: test, lint)'])
    expect(verdicts(['composer run-script phpstan'])).toEqual(['verify[0] "composer run-script phpstan": composer.json has no "phpstan" script (scripts: analyse)'])
    expect(verdicts(['definitely-not-a-cswarm-binary --ci'])).toEqual(['verify[0] "definitely-not-a-cswarm-binary --ci": definitely-not-a-cswarm-binary is not on PATH or in node_modules/.bin, vendor/bin, .venv/bin'])
    expect(verdicts(['./scripts/analyse'])).toEqual(['verify[0] "./scripts/analyse": ./scripts/analyse does not exist in the repository'])
    expect(verdicts(['bash scripts/missing-check.sh'])).toEqual(['verify[0] "bash scripts/missing-check.sh": scripts/missing-check.sh does not exist in the repository'])
    // A workspace flag points at another package; a test file the mission creates is fine.
    expect(verdicts(['npm run build --workspace=api'])).toEqual([])
    const creates = preflightMission(repo.root, ready({ files: [...ready().files, 'tests/Feature/NewHealth.test.mjs'], verify: ['node tests/Feature/NewHealth.test.mjs'] }))
    expect(creates.failures).toEqual([])
    expect(creates.summary.greenfield).toEqual(['tests/Feature/NewHealth.test.mjs'])
  })

  it('a cd into a sub-package reads that package.json; env assignments and && chains are followed', () => {
    const repo = appRepo()
    repo.write('web/package.json', JSON.stringify({ scripts: { 'test:unit': 'vitest' } }))
    const failures = (verify: string[]) => preflightMission(repo.root, ready({ verify })).failures.map(failure => failure.detail)
    expect(failures(['cd web && npm run test:unit', 'CI=1 npm test'])).toEqual([])
    expect(failures(['cd web && npm run lint'])).toEqual(['verify[0] "cd web && npm run lint": web/package.json has no "lint" script (scripts: test:unit)'])
    expect(failures(['cd nowhere && npm test'])).toEqual(['verify[0] "cd nowhere && npm test": cd "nowhere" is not a directory of this repository'])
    expect(commandSegments('a "b && c" && d | e; f')).toEqual([['a', 'b && c'], ['d'], ['e'], ['f']])
    expect(splitWords(`php -r 'echo 1;' "x y"`)).toEqual(['php', '-r', 'echo 1;', 'x y'])
  })

  it('an untracked root .env is surfaced as a one-line note (a tracked one is not)', () => {
    const repo = appRepo()
    expect(preflightMission(repo.root, ready()).summary.notes).toEqual([])
    repo.write('.env', 'DB_HOST=127.0.0.1\n')
    expect(preflightMission(repo.root, ready()).summary.notes).toEqual([UNTRACKED_ENV_NOTE])
    expect(UNTRACKED_ENV_NOTE).toBe('Note: root .env untracked; worktrees get tracked files + deps.')
  })

  it('runs in well under 100 ms with no shell', () => {
    const repo = appRepo()
    preflightMission(repo.root, ready())
    // v0.1.18: the fastest of 5 calls (was their mean): its own cost, not a loaded machine's scheduling noise.
    expect(fastestOf(() => preflightMission(repo.root, ready({ verify: ['npm test', 'cd app && ls', 'bash scripts/run-e2e.sh'], env_verified: 'Probed: stack up' })), 5).ms).toBeLessThan(100)
    expect(read('supervisor/preflight.ts')).not.toMatch(/shell:\s*true|execSync|exec\(/)
  })
})

// ---------------------------------------------------------------------------------------------
// The CLI: the gate runs before .swarm/proposed-mission.json is written

describe('supervisor-cli propose / validate-mission --stdin run the gate first', () => {
  // v0.2 #30 (D4): a hedge is an advisory note on the staged plan, no longer a refusal.
  it('a hedged plan is staged, with the hedge as an advisory note', async () => {
    const repo = appRepo()
    const run = await runCli(CLI, ['propose', '--repo', repo.root, '--plan-json', JSON.stringify(ready({ goal: 'Wire health checks (a starting point)' }))], repo.root)
    expect(run.code, run.stdout).toBe(0)
    expect(run.json.preflight).toMatchObject({ notes: ['Advisory PREFLIGHT_HEDGED_PLAN: goal says "starting point": "Wire health checks (a starting point)"'] })
    expect(existsSync(join(repo.root, '.swarm', 'proposed-mission.json'))).toBe(true)
  })

  it('a ready plan is staged, with the preflight summary (greenfield files, .env note, env_verified)', async () => {
    const repo = appRepo()
    repo.write('.env', 'APP_KEY=x\n')
    const plan = ready({ files: [...ready().files, 'app/Health/Db.php'], verify: ['npm test', 'bash scripts/run-e2e.sh'], env_verified: 'Probed: Docker up on :3000' })
    const run = await runCli(CLI, ['propose', '--repo', repo.root, '--plan-json', JSON.stringify(plan)], repo.root)
    expect(run.code, run.stdout).toBe(0)
    // v0.1.16 100x planning: the $0 file index rides along (the test file is WAIVED, the rest NO RULE).
    expect(run.json.preflight).toEqual({ existing: ready().files, greenfield: ['app/Health/Db.php'], missing: [], notes: [UNTRACKED_ENV_NOTE], env_verified: 'Probed: Docker up on :3000', file_index: { path: '.swarm/context/health-checks-batch-1-file-index.md', files: 4, bytes: expect.any(Number), no_rule: 3, stale: 0 } })
    expect(existsSync(join(repo.root, '.swarm', 'proposed-mission.json'))).toBe(true)
  })

  it('the Mod form takes env_verified / allow_large_scope through --preflight-json; --mission files skip the gate', { timeout: 30_000 }, async () => {
    const repo = appRepo()
    const built = flatMissionToPacket(ready({ verify: ['bash scripts/run-e2e.sh'] }))
    if (!built.ok) throw new Error(built.errors.join('; '))
    const refused = await runCli(CLI, ['validate-mission', '--repo', repo.root, '--mission-json', JSON.stringify(built.mission)], repo.root)
    expect(refused.json.code).toBe('PREFLIGHT_VERIFY_INVALID')
    const probed = await runCli(CLI, ['validate-mission', '--repo', repo.root, '--mission-json', JSON.stringify(built.mission), '--preflight-json', JSON.stringify({ env_verified: 'Probed: stack up' })], repo.root)
    expect(probed.code, probed.stdout).toBe(0)
  })
})

// ---------------------------------------------------------------------------------------------
// Main Chat's routing context and the intent-triage skill carry the pre-plan /approve checklist

describe('pre-plan /approve checklist in prompt.context and intent-triage', () => {
  it('ROUTING_POLICY tells Main Chat to probe, ask, and batch before propose_mission', () => {
    for (const needle of ['unattended', 'AskUserQuestion', 'scripts/run-e2e.sh', '1-5 tickets', '12 files', 'safe-merge', 'after DONE', 'env_verified']) expect(ROUTING_POLICY, needle).toContain(needle)
    expect(ROUTING_POLICY).not.toMatch(/Skill\(|intent-triage/)
  })

  it('skills/intent-triage/SKILL.md carries the checklist and stays under 60 lines', () => {
    const skill = read('skills/intent-triage/SKILL.md')
    expect(skill.split('\n').length).toBeLessThan(SKILL_MAX_LINES)
    for (const needle of ['Gather & probe first', 'Stop & ask on any gap', 'Batch & separate concerns', 'AskUserQuestion', 'env_verified', 'allow_large_scope']) expect(skill, needle).toContain(needle)
  })

  it('propose_mission tells the model the gate exists', () => {
    const register = read('hooks/register.ts')
    expect(register).toMatch(/env_verified: \{ type: 'string', minLength: 1, maxLength: ENV_VERIFIED_MAX/)
    expect(ENV_VERIFIED_MAX).toBe(120)
    expect(register).toMatch(/allow_large_scope: \{ type: 'boolean'/)
  })
})

// ---------------------------------------------------------------------------------------------
// The pane: no clipped set-aside line; an Env line in the Plan Preview

function staged(id: string, extra: Record<string, unknown> = {}, env: string[] = []): SwarmUiState {
  const built = flatMissionToPacket(ready({ id, ...extra }))
  if (!built.ok) throw new Error(built.errors.join('; '))
  return reduceUiState(initialUiState(), {
    type: 'MISSION_PROPOSED',
    missionId: id,
    anchorHash: 'a'.repeat(64),
    missionHash: 'b'.repeat(64),
    baseCommit: 'c'.repeat(40),
    proposedTurn: 1,
    anchorTotals: { oc: 2, inv: 1, pr: 1 },
    preview: { ...planPreviewOf(built.mission), ...(env.length > 0 ? { env } : {}) },
  })
}

describe('pane copy', () => {
  it('a set-aside draft reads `Draft set aside · <id>`, whole within 64 cols even for a 36-char slug', () => {
    const id = 'health-checks-prod-ready-milestone26'
    expect(id).toHaveLength(36)
    const state = reduceUiState(staged(id), { type: 'PROPOSAL_INVALIDATED' })
    const line = paneFrameLines(state, 20).find(item => item.key === 'set-aside')
    expect(line?.text).toBe(`Draft set aside · ${id}`)
    expect(line?.text.length).toBeLessThanOrEqual(54)
    expect(paneFrameLines(state, 20).map(item => item.text).join('\n')).not.toMatch(/not appr|was set aside/)
  })

  it('the Plan Preview shows `Env      <summary>` lines within 64 cols, and none when there is nothing to say', () => {
    const env = ['Probed: Docker up on :3000; Playwright local target exited 0', UNTRACKED_ENV_NOTE]
    const lines = paneFrameLines(staged('health-checks-batch-1', {}, env), 20)
    const envLines = lines.filter(item => item.key.startsWith('env-'))
    expect(envLines.map(item => item.text)).toEqual(['Env      Probed: Docker up on :3000; Playwright local target', '         exited 0', '         root .env untracked · not in worktrees'])
    for (const item of lines) expect(item.text.length, item.text).toBeLessThanOrEqual(PANE_TEXT_WIDTH)
    expect(lines).toHaveLength(20)
    expect(paneFrameLines(staged('health-checks-batch-1'), 20).some(item => item.key.startsWith('env-'))).toBe(false)
  })

  it('Plan Preview rows cut at a word boundary: no word is clipped mid-way (the live 180x48 run showed `{ nam…`)', () => {
    const checks = [
      "src/health.js exports dbCheck(ping) returning { name: 'db', ok } from the injected ping",
      'src/registry.js includes dbCheck in checks after appCheck',
      'A unit test asserts runAll() returns status 503 when the db ping fails',
      'The existing 200 test still passes with a healthy default ping',
    ]
    const lines = paneFrameLines(staged('db-health-check', { checks, goal: 'Add a db health check with an injectable ping, register it, and unit-test that a failing db ping yields 503.' }), 20)
    const rows = lines.filter(item => item.key.startsWith('check-')).map(item => item.text)
    expect(rows).toEqual([
      'Checks   1  src/health.js exports dbCheck(ping) returning {…',
      '         2  src/registry.js includes dbCheck in checks after…',
      '         3  A unit test asserts runAll() returns status 503…',
      '         4  The existing 200 test still passes with a healthy…',
    ])
    for (const item of lines) {
      expect(item.text.length, item.text).toBeLessThanOrEqual(PANE_TEXT_WIDTH)
      const words = item.text.replace(/…$/, '').split(/\s+/).filter(Boolean)
      const last = words[words.length - 1] ?? ''
      // A cut row ends on a whole word of its source text.
      if (item.text.endsWith('…') && item.key.startsWith('check-')) expect(checks.some(check => check.split(' ').includes(last)), item.text).toBe(true)
    }
  })

  it('the receipt stays two plain lines, plus the .env note when there is one', () => {
    const built = flatMissionToPacket(ready())
    if (!built.ok) throw new Error(built.errors.join('; '))
    const preview = planPreviewOf(built.mission)
    expect(formatProposalStaged(preview).split('\n')).toHaveLength(2)
    expect(formatProposalStaged({ ...preview, notes: [UNTRACKED_ENV_NOTE] }).split('\n')).toEqual([
      'Staged plan "health-checks-batch-1".',
      UNTRACKED_ENV_NOTE,
      'Review in the Swarm panel, then /approve or reply to adjust.',
    ])
  })
})
