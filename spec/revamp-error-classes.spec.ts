// v0.2 E1.2 (#5) · typed error classes (design §3.3). The code inventory is read from
// supervisor/**/*.ts and shared/**/*.ts (subdirectories such as supervisor/runtime included), so a newly emitted code that the table does not class fails here.
// Pure, offline: no git, no model, no network.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CODE_CLASSES, ERROR_CLASS_CODES, ERROR_CLASSES, ErrorClass, buildCodeClasses, classOfCode, classify, classifyCode, usageResetOf } from '../shared/errors'
import { RESULT_STATUSES, WORKER_BLOCKER_KINDS } from '../shared/schemas'
import { PLAN_BLOCKER_CODES } from '../shared/task-audit'
import { CswarmError } from '../supervisor/support'
import { classifyAgentResult } from '../supervisor/transport'

const ROOT = join(import.meta.dirname, '..')
/** Where codes are emitted: the supervisor, and the shared modules whose codes it throws or reports. */
const SOURCE_DIRS = ['supervisor', 'shared']
const CODE = '([A-Z][A-Z0-9_]+)'

/** Source of every supervisor and shared module (but the table itself), comment lines dropped. */
function codeSources(): Map<string, string> {
  const out = new Map<string, string>()
  for (const dir of SOURCE_DIRS) {
    // Recursive (#17): supervisor/runtime/, and later kernel/ and the rest, emit codes too.
    for (const name of readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' }).filter(n => n.endsWith('.ts')).map(n => n.split('\\').join('/')).sort()) {
      if (dir === 'shared' && name === 'errors.ts') continue
      const text = readFileSync(join(ROOT, dir, name), 'utf8')
      out.set(`${dir}/${name}`, text.split('\n').filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n'))
    }
  }
  return out
}

type Inventory = { codes: Set<string>; reasonPrefixes: Set<string>; families: Set<string> }

/**
 * The ways a supervisor module emits a failure code: thrown/stopped/refused with a literal code,
 * a helper taking a code argument, a `code:` field, a code constant, a `...Code` union type, a
 * `*_CODES` list, a `CODE: reason` string prefix, and a `PREFIX_${...}` dynamic family.
 */
function inventory(): Inventory {
  const codes = new Set<string>()
  const reasonPrefixes = new Set<string>()
  const families = new Set<string>()
  for (const text of codeSources().values()) {
    const add = (re: RegExp, set: Set<string>): void => { for (const m of text.matchAll(re)) set.add(m[1] as string) }
    add(new RegExp(`(?:\\bnew CswarmError|\\bnew CheckFailure|\\bfail|\\bstop|\\brefuse)\\(\\s*'${CODE}'`, 'g'), codes)
    add(new RegExp(`\\b(?:readJsonFile|parseJsonFlag|mustGit)\\([^()]*'${CODE}'`, 'g'), codes)
    add(new RegExp(`\\bcode:\\s*'${CODE}'`, 'g'), codes)
    add(new RegExp(`\\bconst ${CODE}\\s*=\\s*'\\1'`, 'g'), codes)
    // A `code` field or variable set by an expression: `code: x ?? 'A'`, `const code = c ? y : 'B'`.
    for (const m of text.matchAll(/\bcode\s*(?::|=(?!=))\s*([^,;\n]*)/g)) for (const q of (m[1] as string).matchAll(/'([A-Z][A-Z0-9_]+)'/g)) codes.add(q[1] as string)
    // A verdict used as a code: `.filter(s => s.verdict === 'FAIL' || ...).map(s => ({ code: s.verdict }))`.
    for (const line of text.split('\n').filter(l => /\bcode:\s*\w+\.verdict\b/.test(l))) for (const q of line.matchAll(/verdict === '([A-Z][A-Z0-9_]+)'/g)) codes.add(q[1] as string)
    for (const m of text.matchAll(/\btype \w+Code\s*=((?:\s*\|?\s*'[A-Z][A-Z0-9_]+')+)/g)) for (const q of (m[1] as string).matchAll(/'([A-Z][A-Z0-9_]+)'/g)) codes.add(q[1] as string)
    for (const m of text.matchAll(/\b[A-Z_]*_CODES\b[^=\n]*=\s*(?:new Set\(\s*)?\[([^\]]*)\]/g)) for (const q of (m[1] as string).matchAll(/'([A-Z][A-Z0-9_]+)'/g)) codes.add(q[1] as string)
    add(new RegExp(`['"\`]${CODE}: `, 'g'), reasonPrefixes)
    add(/`([A-Z][A-Z0-9_]*_)\$\{/g, families)
  }
  return { codes, reasonPrefixes, families }
}

/**
 * Upper-case labels the patterns above also match that are not failure codes: prompt and report
 * section labels (`GOAL: `, `SCOPE: `), and the `code: 'ADMITTED'` sentinel of the monolith audit scenario. Each must
 * still be found, so this list cannot hide a real code by going stale.
 */
const NOT_FAILURE_CODES = [
  'ADMITTED', 'ADMITTED_RECEIPTS', 'ALREADY_IN_CONTEXT', 'BASE_COMMIT', 'BFS', 'BLOCKER_RECORDED', 'BOARD_DECISIONS',
  'CHECKPOINT_DECISIONS', 'COMPLETED_TASK_IDS', 'DATA_SHAPE', 'DEFERRED_OUTCOMES', 'ENGINE_WRITTEN', 'ENTERPRISE_SOAK', 'FINDINGS', 'GOAL', 'LIVE',
  'MISSION', 'MODE', 'NOT_YOUR_FILE', 'OUTCOMES', 'OUTCOME_ANCHOR', 'OUTSIDE_SCOPE', 'OVERSIZED', 'PLAN_BLOCKER_RECORDED',
  'REMAINING_TASKS', 'REPLAN_FROM_WAVE', 'RESULT', 'SCOPE', 'SCOPE_EXTENDED_RULE', 'SEAM', 'SEAM_DEFERRED', 'SOFT_CAP_REACHED', 'STAGING_HEAD',
  'SUPERVISOR_VERIFY', 'TURN_FREEZE', 'UI', 'WAVE_SCOPE', 'WHY', 'WORKFLOW_AUDIT',
]

/** Dynamic families whose members come from a closed source enum: each member must be classed. */
const CLOSED_FAMILIES: ReadonlyMap<string, readonly string[]> = new Map([
  ['PLAN_BLOCKER_', [...PLAN_BLOCKER_CODES]],
  ['WORKER_BLOCKER_', WORKER_BLOCKER_KINDS.map(kind => kind.toUpperCase())],
  ['WORKER_REPORTED_', RESULT_STATUSES.filter(status => status !== 'DONE')],
])
/** Open families (a gh exit status, a lint rule id): their members take the default class. */
const OPEN_FAMILIES = ['GH_EXIT_', 'LINT_RULE_']

describe('every supervisor code maps to exactly one class', () => {
  const found = inventory()
  const labels = new Set(NOT_FAILURE_CODES)
  const emitted = [...new Set([...found.codes, ...found.reasonPrefixes])].filter(code => !labels.has(code)).sort()

  it('the scan finds the supervisor code inventory', () => {
    // A broken scanner (or a moved directory) must not pass vacuously.
    expect(emitted.length).toBeGreaterThan(200)
    expect(emitted).toEqual(expect.arrayContaining(['USAGE', 'GIT_FAILED', 'RATE_LIMITED', 'BOARD_LOCK_TIMEOUT', 'MISSION_HASH_MISMATCH']))
  })

  it('the scan reaches codes set through variables and shared modules', () => {
    // shared/task-audit.ts, shared/preflight.ts, shared/gh-policy.ts; `code: x ?? 'CODE'`; `c ? y : 'CODE'`; a verdict used as a code.
    expect(emitted).toEqual(expect.arrayContaining([
      'TASK_PACKET_OUT_OF_SANDBOX', 'TASK_PACKET_UNEXPANDED_TICKET_REF', 'TASK_VERIFY_NPX_NETWORK_INSTALL', 'TASK_VERIFY_TSC_FILE_WITH_TSCONFIG',
      'PREFLIGHT_UNRESOLVED_REQUIREMENTS', 'PREFLIGHT_HEDGED_PLAN', 'PREFLIGHT_BATCH_TOO_LARGE', 'PREFLIGHT_OUT_OF_SANDBOX',
      'GH_WRITE_VERB', 'GH_GRAPHQL_MUTATION', 'MODEL_FAILED', 'TOOL_ERROR', 'BROKEN', 'STALE', 'FAIL',
    ]))
  })

  it('the scan reaches supervisor subdirectories (supervisor/runtime/activity.ts, #17)', () => {
    const runtime = codeSources().get('supervisor/runtime/activity.ts')
    expect(runtime).toBeDefined()
    expect(emitted).toEqual(expect.arrayContaining(['ACTIVITY_IDLE', 'ACTIVITY_TIMEOUT']))
  })

  it('reviewed classes: a stale approval and preflight refusals are PREREQUISITE, a broken ledger row is a task fault', () => {
    expect(classOfCode('MISSION_HASH_MISMATCH')).toBe(ErrorClass.PREREQUISITE)
    expect(['PREFLIGHT_UNRESOLVED_REQUIREMENTS', 'PREFLIGHT_HEDGED_PLAN', 'PREFLIGHT_BATCH_TOO_LARGE', 'PREFLIGHT_OUT_OF_SANDBOX', 'PREFLIGHT_SCOPE_INVALID'].map(classOfCode)).toEqual(Array(5).fill(ErrorClass.PREREQUISITE))
    expect(classOfCode('BROKEN')).toBe(ErrorClass.TASK_FAULT)
    expect(CODE_CLASSES.get('BROKEN')).toBe(ErrorClass.TASK_FAULT)
    expect(['INVALID_ANCHOR_HASH', 'RECEIPT_SPEC_CARD_TAMPERED', 'RECEIPT_EDIT_SLICES_TAMPERED'].map(classOfCode)).toEqual(Array(3).fill(ErrorClass.INVARIANT))
  })

  it('every emitted code is in the table', () => {
    expect(emitted.filter(code => !CODE_CLASSES.has(code))).toEqual([])
  })

  it('every member of a closed dynamic family is in the table', () => {
    const missing = [...CLOSED_FAMILIES].flatMap(([prefix, members]) => members.map(member => `${prefix}${member}`)).filter(code => !CODE_CLASSES.has(code))
    expect(missing).toEqual([])
  })

  it('the dynamic families found are exactly the known closed and open ones', () => {
    expect([...found.families].sort()).toEqual([...CLOSED_FAMILIES.keys(), ...OPEN_FAMILIES].sort())
  })

  it('every non-code label is still matched by the scan', () => {
    const all = new Set([...found.codes, ...found.reasonPrefixes])
    expect(NOT_FAILURE_CODES.filter(label => !all.has(label))).toEqual([])
    expect(NOT_FAILURE_CODES.filter(label => CODE_CLASSES.has(label))).toEqual([])
  })

  it('no code is listed under two classes, and every class is a known one', () => {
    const listed = ERROR_CLASSES.flatMap(cls => ERROR_CLASS_CODES[cls])
    expect(listed.length).toBe(CODE_CLASSES.size)
    expect(Object.keys(ERROR_CLASS_CODES).sort()).toEqual([...ERROR_CLASSES].sort())
    expect(() => buildCodeClasses({ ...ERROR_CLASS_CODES, TRANSIENT: [...ERROR_CLASS_CODES.TRANSIENT, 'USAGE'] })).toThrow(/USAGE/)
  })
})

describe('classifier fixtures: SDK / API error text', () => {
  const cases: Array<[string, ErrorClass, string]> = [
    ['API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', ErrorClass.TRANSIENT, 'overloaded'],
    ['API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}', ErrorClass.TRANSIENT, 'rate_limit'],
    ['API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}', ErrorClass.TRANSIENT, 'network'],
    ['API Error: 503 Service Unavailable', ErrorClass.TRANSIENT, 'network'],
    ['Stream idle timeout - partial response received', ErrorClass.TRANSIENT, 'stream_idle'],
    ['API Error: Connection error.', ErrorClass.TRANSIENT, 'network'],
    ['Invalid API key · Please run /login', ErrorClass.PREREQUISITE, 'credential'],
    ['API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}', ErrorClass.PREREQUISITE, 'credential'],
    ['Credit balance is too low', ErrorClass.PREREQUISITE, 'credential'],
    ['Claude Code returned an error result: Reached maximum number of turns (40)', ErrorClass.TASK_FAULT, 'turn_limit'],
    ['API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 212345 tokens > 200000 maximum"}}', ErrorClass.TASK_FAULT, 'context_budget'],
  ]
  it.each(cases)('%s', (text, cls, rule) => {
    expect(classify(text)).toEqual({ class: cls, rule })
  })

  it('near misses are not over-matched (review #5)', () => {
    expect(classify('HTTP 404: Not Found').class).toBe(ErrorClass.TASK_FAULT)
    expect(classify('bash: vitest: command not found').class).toBe(ErrorClass.SYSTEMIC)
    expect(classify('/bin/sh: tsc: not found').class).toBe(ErrorClass.SYSTEMIC)
    expect(classify('Rate limit resets in 60 seconds')).toEqual({ class: ErrorClass.TRANSIENT, rule: 'rate_limit' })
    expect(classify('FAIL spec/overloaded.spec.ts > handles a burst').class).toBe(ErrorClass.TASK_FAULT)
    expect(classify('error in src/overloaded/queue.ts:12').class).toBe(ErrorClass.TASK_FAULT)
    expect(classify('Overloaded').class).toBe(ErrorClass.TRANSIENT)
    expect(classify('The API is overloaded.').class).toBe(ErrorClass.TRANSIENT)
    expect(classify('read ANTHROPIC_API_KEY from the environment and pass it to the client').class).toBe(ErrorClass.TASK_FAULT)
    expect(classify('ANTHROPIC_API_KEY is not set').class).toBe(ErrorClass.PREREQUISITE)
    expect(classify('Error: missing ANTHROPIC_API_KEY').class).toBe(ErrorClass.PREREQUISITE)
  })

  it('a Node errno object is classed by its code', () => {
    expect(classify(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toEqual({ class: ErrorClass.TRANSIENT, rule: 'errno', code: 'ECONNRESET' })
    expect(classify(Object.assign(new Error('write failed'), { code: 'ENOSPC' }))).toEqual({ class: ErrorClass.SYSTEMIC, rule: 'errno', code: 'ENOSPC' })
  })

  it('an SDK error object with a 529 status is transient', () => {
    expect(classify({ status: 529, error: { type: 'overloaded_error', message: 'Overloaded' } }).class).toBe(ErrorClass.TRANSIENT)
    expect(classify({ status: 503, message: 'upstream' })).toEqual({ class: ErrorClass.TRANSIENT, rule: 'http_503' })
  })
})

describe('classifier fixtures: git stderr', () => {
  const cases: Array<[string, ErrorClass]> = [
    ["fatal: Unable to create '/r/.git/index.lock': File exists.\n\nAnother git process seems to be running in this repository", ErrorClass.TRANSIENT],
    ["error: cannot lock ref 'refs/heads/swarm/t1': is at 1a2b but expected 3c4d", ErrorClass.TRANSIENT],
    ["fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com", ErrorClass.TRANSIENT],
    ['fatal: the remote end hung up unexpectedly', ErrorClass.TRANSIENT],
    ['git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.', ErrorClass.PREREQUISITE],
    ['fatal: not a git repository (or any of the parent directories): .git', ErrorClass.SYSTEMIC],
    ['error: unable to write file a.ts: No space left on device', ErrorClass.SYSTEMIC],
    ['sh: 1: vitest: not found', ErrorClass.SYSTEMIC],
    ['CONFLICT (content): Merge conflict in a.ts\nAutomatic merge failed; fix conflicts and then commit the result.', ErrorClass.TASK_FAULT],
  ]
  it.each(cases)('%s', (stderr, cls) => {
    expect(classify(stderr).class).toBe(cls)
  })

  it('GIT_FAILED is refined by its stderr: a lock is transient, a conflict stays systemic', () => {
    expect(classifyCode('GIT_FAILED', "fatal: Unable to create '/r/.git/index.lock': File exists.")).toEqual({ class: ErrorClass.TRANSIENT, rule: 'git_lock', code: 'GIT_FAILED' })
    expect(classifyCode('GIT_FAILED', 'CONFLICT (content): Merge conflict in a.ts')).toEqual({ class: ErrorClass.SYSTEMIC, rule: 'code', code: 'GIT_FAILED' })
  })

  it('a table code is not refined by text: a tamper stays INVARIANT whatever its message says', () => {
    expect(classifyCode('ANCHOR_HASH_TAMPERED', 'fetch failed while reading index.lock').class).toBe(ErrorClass.INVARIANT)
  })
})

describe('usage-limit messages are USAGE_WINDOW with the reset time', () => {
  it('an epoch reset (Claude Code "usage limit reached|<epoch>")', () => {
    expect(classify('Claude AI usage limit reached|1760000000')).toEqual({ class: ErrorClass.USAGE_WINDOW, rule: 'usage_limit', resetAt: '2025-10-09T08:53:20.000Z' })
    expect(usageResetOf('Claude AI usage limit reached|1760000000123')).toBe('2025-10-09T08:53:20.123Z')
  })

  it('a wall-clock reset in a named zone, taken as its next occurrence', () => {
    const text = '5-hour limit reached ∙ resets 3pm (America/New_York)'
    expect(classify(text, { now: new Date('2026-01-15T12:00:00Z') })).toEqual({ class: ErrorClass.USAGE_WINDOW, rule: 'usage_limit', resetAt: '2026-01-15T20:00:00.000Z' })
    expect(classify(text, { now: new Date('2026-01-15T22:00:00Z') }).resetAt).toBe('2026-01-16T20:00:00.000Z')
    expect(classify('Session limit reached ∙ resets 9:30am', { now: new Date('2026-07-01T12:00:00Z'), timeZone: 'Europe/Berlin' }).resetAt).toBe('2026-07-02T07:30:00.000Z')
  })

  it('a dated reset and an ISO reset', () => {
    expect(usageResetOf('Weekly limit reached ∙ resets Oct 9, 10am (Europe/Berlin)', { now: new Date('2026-10-01T00:00:00Z') })).toBe('2026-10-09T08:00:00.000Z')
    expect(classify('You have hit your usage limit. Your limit will reset at 2026-03-04T05:06:07Z').resetAt).toBe('2026-03-04T05:06:07.000Z')
  })

  it('the reset phrase and epoch outrank a stray ISO timestamp', () => {
    const now = new Date('2026-01-15T12:00:00Z')
    expect(usageResetOf('[2026-01-15T11:59:00Z] Session limit reached ∙ resets 3pm (America/New_York)', { now })).toBe('2026-01-15T20:00:00.000Z')
    expect(usageResetOf('[2026-01-15T11:59:00Z] Claude AI usage limit reached|1760000000', { now })).toBe('2025-10-09T08:53:20.000Z')
    expect(usageResetOf('logged 2026-01-15T11:59:00Z: usage limit, resets at 2026-01-15T18:00:00Z', { now })).toBe('2026-01-15T18:00:00.000Z')
  })

  it('an impossible date gives no reset', () => {
    expect(usageResetOf('Weekly limit reached ∙ resets Feb 31, 10am (Europe/Berlin)', { now: new Date('2026-01-15T12:00:00Z') })).toBeUndefined()
    expect(usageResetOf('Weekly limit reached ∙ resets Apr 31, 10am (Europe/Berlin)', { now: new Date('2026-01-15T12:00:00Z') })).toBeUndefined()
    expect(usageResetOf('Weekly limit reached ∙ resets Feb 28, 10am (Europe/Berlin)', { now: new Date('2026-01-15T12:00:00Z') })).toBe('2026-02-28T09:00:00.000Z')
  })

  it('a usage limit with no time is still USAGE_WINDOW, with no reset', () => {
    expect(classify('Claude usage limit reached. Try again later.')).toEqual({ class: ErrorClass.USAGE_WINDOW, rule: 'usage_limit' })
    expect(usageResetOf('resets 3pm (Not/AZone)')).toBeUndefined()
  })

  it('a usage limit outranks a 429 status on an SDK error object', () => {
    expect(classify({ status: 429, message: 'Claude AI usage limit reached|1760000000' })).toEqual({ class: ErrorClass.USAGE_WINDOW, rule: 'usage_limit', resetAt: '2025-10-09T08:53:20.000Z' })
  })
})

describe('unknown is TASK_FAULT, never INVARIANT', () => {
  it.each([['something odd happened'], [''], [undefined], [null], [42], [{}], [new Error('boom')], [{ code: 'NO_SUCH_CODE', message: 'x' }]])('%s', value => {
    expect(classify(value).class).toBe(ErrorClass.TASK_FAULT)
  })

  it('a reason string is never classed by its CODE: prefix', () => {
    expect(classify('INVALID_RECEIPT_SIGNATURE: forged receipt').class).toBe(ErrorClass.TASK_FAULT)
    expect(classify('PREFLIGHT_UNRESOLVED: missing x').class).toBe(ErrorClass.TASK_FAULT)
  })

  it('an unknown code is TASK_FAULT and nothing outside the table yields INVARIANT', () => {
    expect(classifyCode('SOME_NEW_CODE', 'tampered forged invariant')).toEqual({ class: ErrorClass.TASK_FAULT, rule: 'default', code: 'SOME_NEW_CODE' })
    expect(classify({ class: 'NOT_A_CLASS', message: 'x' }).class).toBe(ErrorClass.TASK_FAULT)
  })
})

describe('CswarmError carries its class', () => {
  it('from the table, refined by message for wrapper codes, defaulting to TASK_FAULT', () => {
    expect(new CswarmError('ANCHOR_HASH_TAMPERED', 'anchor changed').class).toBe(ErrorClass.INVARIANT)
    expect(new CswarmError('USAGE', 'usage: x').class).toBe(ErrorClass.PREREQUISITE)
    expect(new CswarmError('BOARD_LOCK_TIMEOUT', 'lock').class).toBe(ErrorClass.TRANSIENT)
    expect(new CswarmError('GIT_FAILED', "fatal: Unable to create '/r/.git/index.lock': File exists.").class).toBe(ErrorClass.TRANSIENT)
    expect(new CswarmError('GIT_FAILED', 'fatal: bad object').class).toBe(ErrorClass.SYSTEMIC)
    expect(new CswarmError('SOME_NEW_CODE', 'x').class).toBe(ErrorClass.TASK_FAULT)
  })

  it('classify() keeps the class a CswarmError carries', () => {
    expect(classify(new CswarmError('ANCHOR_HASH_TAMPERED', 'x'))).toEqual({ class: ErrorClass.INVARIANT, rule: 'carried', code: 'ANCHOR_HASH_TAMPERED' })
    expect(classify(new CswarmError('MISSION_HASH_MISMATCH', 'x'))).toEqual({ class: ErrorClass.PREREQUISITE, rule: 'carried', code: 'MISSION_HASH_MISMATCH' })
  })
})

describe('classifyAgentResult classes a worker outcome without reading reason prefixes', () => {
  it('maps outcomes, blockers and error text', () => {
    expect(classifyAgentResult({ outcome: 'COMPLETED' })).toBeUndefined()
    expect(classifyAgentResult({ outcome: 'ABORTED' })?.class).toBe(ErrorClass.TRANSIENT)
    expect(classifyAgentResult({ outcome: 'HARD_CAPPED' })?.class).toBe(ErrorClass.TASK_FAULT)
    expect(classifyAgentResult({ outcome: 'FAILED', blocker: { kind: 'missing_env_or_cred', summary: 's', requested_paths: [] } })).toEqual({ class: ErrorClass.PREREQUISITE, rule: 'blocker', code: 'WORKER_BLOCKER_MISSING_ENV_OR_CRED' })
    expect(classifyAgentResult({ outcome: 'FAILED', blocker: { kind: 'broken_toolchain', summary: 's', requested_paths: [] } })?.class).toBe(ErrorClass.SYSTEMIC)
    expect(classifyAgentResult({ outcome: 'NEED_CONTEXT', blocker: { kind: 'missing_slice', summary: 's', requested_paths: ['a.ts'] } })?.class).toBe(ErrorClass.TASK_FAULT)
    expect(classifyAgentResult({ outcome: 'FAILED', planBlocker: { code: 'NEEDS_HOST_OR_LIVE_ENV', reason: 'r', missing_items: [] } })).toEqual({ class: ErrorClass.PREREQUISITE, rule: 'plan_blocker', code: 'PLAN_BLOCKER_NEEDS_HOST_OR_LIVE_ENV' })
    expect(classifyAgentResult({ outcome: 'FAILED', error: 'API Error: 529 overloaded_error' })?.class).toBe(ErrorClass.TRANSIENT)
    expect(classifyAgentResult({ outcome: 'FAILED', error: 'Claude AI usage limit reached|1760000000' })).toEqual({ class: ErrorClass.USAGE_WINDOW, rule: 'usage_limit', resetAt: '2025-10-09T08:53:20.000Z' })
    expect(classifyAgentResult({ outcome: 'FAILED', error: 'WORKER_FAILED: ANCHOR_HASH_TAMPERED' })?.class).toBe(ErrorClass.TASK_FAULT)
  })
})
