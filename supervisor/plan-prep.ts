// v0.1.16 Michelin: the $0 plan scaffold orch-w1 reads on turn 1. No model, no network, no shell.
// Bounded so it runs well under 100 ms on a normal repository: the walk skips vendored and build
// trees and stops at WALK_MAX_ENTRIES paths, at most SCAN_MAX_FILES files are read, each capped at
// READ_MAX_BYTES.
//
// - literals: the strings the mission says verbatim (quoted/backticked text, X-* and well-known
//   headers, ALL_CAPS_CODES, HTTP statuses in status context, exported names).
// - topology: the scope's local import DAG (relative, tsconfig paths, composer PSR-4, go.mod,
//   Python, and package.json `imports` `#subpath` maps), each file a core / seam / leaf.
// - oneWayDoors: files with hard-to-reverse signals (money, schema, auth, public exports,
//   destructive fs, production deploys).
// - narrowingTools: the repo's own fast static checks.
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'

import { jsCandidates, loadImportConfig, parseJsonc, scanLocalImports, stripComments, languageOf } from './import-scan'
import { WorkingTreeReader } from './repo-reader'
import type { EntryKind, RepoReader } from './repo-reader'
import { loadAgentLintRules } from './agent-lint'
import { readFilePrefix } from './support'
import type { MissionPacket } from '../shared/schemas'
import { MONOLITH_SLICE_TOKENS, estimateTokensOfBytes } from '../shared/edit-slices'

export const WALK_MAX_ENTRIES = 5_000
export const SCAN_MAX_FILES = 400
export const READ_MAX_BYTES = 64 * 1024
/** v0.1.16 audit (W1-A F16): an edited file is read whole for its imports up to 1 MB. */
export const IMPORT_READ_MAX_BYTES = 1024 * 1024
export const CONTEXT_MAX_BYTES = 24 * 1024
export const LITERALS_MAX = 40
export const LITERAL_MAX_CHARS = 80
export const ONE_WAY_MAX = 40
const EXPORTS_PER_FILE_MAX = 12

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'vendor', 'build', 'coverage', '.swarm', '.next', 'target', '__pycache__', '.venv', 'venv', '.turbo', '.cache'])
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|php|go|py)$/
/** Source code by extension (tests included; TEST_PATH tells them apart). */
export const CODE_FILE = /\.(?:[cm]?[jt]sx?|php|go|py|rb|java|kt|cs|rs|swift|scala)$/
/**
 * Test paths, checked before anything else (v0.1.16 audit W1-A F14: a test fixture's .sql or a
 * test/migrations/ file is a test): test(s)/, __tests__/, __mocks__/, __fixtures__/, fixtures/,
 * testdata/, test-utils/, e2e/, cypress/, playwright/, testing/, mocks/ at any depth (W1-A r3 F28);
 * spec/ at the root only (src/spec/ is code); *.test.* / *.spec.* / *.cy.* / *.e2e.* / *.stories.*
 * code files, test_*.py, conftest.py, tests.py, *_test.go|py|rb, *_spec.rb, setupTests.ts,
 * jest.setup.ts, FooTest.java, FooTest.php (v0.1.17: Laravel/PHPUnit; tests/ and specs/ at any depth,
 * so backend/tests/Unit/... is a test). A 003_create_ab_test.sql migration is not a test.
 */
export const TEST_PATH =
  /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|fixtures|testdata|test-utils|tests?|specs|e2e|cypress|playwright|testing|mocks)\/|^(?:\.\/)?spec\/|\.(?:test|spec|cy|e2e|stories)\.(?:[cm]?[jt]sx?|php|go|py|rb|java|kt|cs|rs|swift|scala)$|(?:^|\/)(?:test_[^/]*|conftest|tests)\.py$|_test\.(?:go|py|rb)$|_spec\.rb$|(?:^|\/)(?:setupTests?|setup-tests|(?:jest|vitest)\.setup)\.[cm]?[jt]sx?$|(?:^|\/)[A-Z]\w*Tests?\.(?:php|java|kt|cs|scala|swift)$/
/** v0.1.16 audit: verify/** and .swarm/** are harness artifacts (ledger, models, lint rules, plans), never product code. */
export const ARTIFACT_PATH = /^(?:\.\/)?(?:verify|\.swarm)\//

export type MissionLike = {
  mission_id?: unknown
  id?: unknown
  goal?: unknown
  acceptance?: unknown
  checks?: unknown
  constraints?: unknown
  guards?: unknown
  outcome_anchor?: unknown
  scope?: unknown
  files?: unknown
  mission?: unknown
}

export type PlanScaffoldMission = Pick<MissionPacket, 'mission_id' | 'goal' | 'acceptance' | 'constraints' | 'outcome_anchor' | 'scope'> | MissionLike

export type TopologyLayer = 'core' | 'seam' | 'leaf'
export type TopologyFile = { path: string; lines: number; exports: string[]; imports: string[]; layer: TopologyLayer }
export type PlanTopology = { files: TopologyFile[]; waves: { core: string[]; later: string[] } }
export type OneWayDoor = { path: string; signals: string[] }

export type PlanScaffold = {
  literals: string[]
  topology: PlanTopology
  oneWayDoors: OneWayDoor[]
  narrowingTools: string[]
  /** Valid rules in verify/agent-lint.json (0 when absent). */
  agentLintRules: number
  /** v0.1.17: scope files over MONOLITH_SLICE_TOKENS, `path (N lines ~T tokens)`: plan them with edit_slices. */
  monoliths?: string[]
}

// ---------------------------------------------------------------------------------------------
// Literals

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const strings = (value: unknown): string[] => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
const fieldsOf = (value: unknown, key: string): string[] => (Array.isArray(value) ? value.flatMap(item => (isRecord(item) ? strings(item[key]) : [])) : [])

const KNOWN_HEADERS = ['Retry-After', 'Idempotency-Key', 'Cache-Control', 'Content-Type', 'Content-Length', 'If-Match', 'If-None-Match', 'Set-Cookie', 'Last-Modified', 'WWW-Authenticate', 'ETag', 'Accept-Language', 'Content-Disposition', 'Access-Control-Allow-Origin']
const QUOTED = /(?<![\w\\])(['"`])([^'"`\n\r]{2,80}?)\1(?![\w])/g
const X_HEADER = /(?<![\w-])X-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g
const CAPS_CODE = /(?<![\w-])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![\w-])/g
const EXPORT_NAME = /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g
const STATUS_NUMBER = /(?<![\w.-])([1-5]\d\d)(?![\w.-])/g
const STATUS_BEFORE = /(?:status|http|code|respon\w*|return\w*|repl\w*|answer\w*|fail\w* with|reject\w* with)\W{0,3}(?:code\W{0,3})?(?:of\W{0,2})?(?:an?\W{1,2})?(?:http\W{0,2})?$/i
const STATUS_AFTER = /^\s*(?:status|response|error|conflict|not found|created|accepted|bad request|unauthori[sz]ed|forbidden|too many|unprocessable|ok\b|no content|gone|internal|service unavailable|payment required|precondition|locked|redirect|moved|see other|temporary)/i

/**
 * Verbatim literals of one text, in order of appearance. `quoted: false` skips quoted and
 * backticked prose (v0.1.17 live gate: ticket evidence such as DEV site names, a DB table, alert
 * codes and UI copy) and keeps only code-shaped literals: headers, CAPS codes, statuses, exports.
 */
export function extractLiterals(text: string, options: { quoted?: boolean } = {}): string[] {
  const found: { at: number; value: string }[] = []
  const add = (at: number, value: string) => {
    const trimmed = value.trim()
    if (trimmed.length >= 2 && trimmed.length <= LITERAL_MAX_CHARS) found.push({ at, value: trimmed })
  }
  if (options.quoted !== false) for (const hit of text.matchAll(QUOTED)) add(hit.index ?? 0, hit[2] as string)
  for (const hit of text.matchAll(X_HEADER)) add(hit.index ?? 0, hit[0])
  for (const header of KNOWN_HEADERS) {
    const pattern = new RegExp(`(?<![\\w-])${header}(?![\\w-])`, 'g')
    for (const hit of text.matchAll(pattern)) add(hit.index ?? 0, hit[0])
  }
  for (const hit of text.matchAll(CAPS_CODE)) add(hit.index ?? 0, hit[0])
  for (const hit of text.matchAll(EXPORT_NAME)) add(hit.index ?? 0, hit[1] as string)
  for (const hit of text.matchAll(STATUS_NUMBER)) {
    const at = hit.index ?? 0
    const before = text.slice(Math.max(0, at - 32), at)
    const after = text.slice(at + 3, at + 40)
    if (STATUS_BEFORE.test(before) || STATUS_AFTER.test(after)) found.push({ at, value: hit[1] as string })
  }
  found.sort((a, b) => a.at - b.at)
  return [...new Set(found.map(item => item.value))]
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function missionTexts(mission: Record<string, unknown>): string[] {
  const anchor = isRecord(mission.outcome_anchor) ? mission.outcome_anchor : {}
  return [
    ...strings(mission.goal),
    ...strings(mission.acceptance),
    ...strings(mission.checks),
    ...strings(mission.constraints),
    ...strings(mission.guards),
    ...strings(anchor.final_outcome_summary),
    ...fieldsOf(anchor.must_be_true, 'assertion'),
    ...fieldsOf(anchor.must_not_break, 'invariant'),
    ...fieldsOf(anchor.proof_contract, 'expected'),
  ]
}

function readCapped(abs: string, max: number): string | undefined {
  try {
    return readFilePrefix(abs, max).toString('utf8')
  } catch {
    return undefined
  }
}

/**
 * The mission's verbatim literals, then the hydrated context file's code-shaped ones (never its
 * quoted ticket prose: evidence, not deliverables), deduplicated, at most LITERALS_MAX.
 */
export function missionLiteralsOf(repoRoot: string, mission: PlanScaffoldMission): string[] {
  const record = unwrapMission(mission)
  const out = new Set<string>()
  for (const text of missionTexts(record)) for (const literal of extractLiterals(text)) out.add(literal)
  const id = typeof record.mission_id === 'string' ? record.mission_id : typeof record.id === 'string' ? record.id : undefined
  if (id !== undefined && SAFE_ID.test(id) && !id.includes('..')) {
    const context = readCapped(join(repoRoot, '.swarm', 'context', `${id}-context.md`), CONTEXT_MAX_BYTES)
    if (context !== undefined) for (const literal of extractLiterals(context, { quoted: false })) out.add(literal)
  }
  return [...out].slice(0, LITERALS_MAX)
}

/** The quoted or backticked spans of one text, trimmed and bounded as extractLiterals bounds them. */
function quotedLiteralsOf(text: string): string[] {
  return [...text.matchAll(QUOTED)].map(hit => (hit[2] as string).trim()).filter(value => value.length >= 2 && value.length <= LITERAL_MAX_CHARS)
}

/**
 * v0.2 E10.7 (#30, F29, D4): missionLiteralsOf split by how each literal was found. `required` are
 * the ones the mission's own fields quote or backtick (the user asked for them verbatim; a plan
 * that drops one is refused). `heuristic` are the rest, guessed by pattern from unquoted text
 * (ALL_CAPS words, headers, statuses, export names) or from the hydrated ticket context; a plan
 * that drops one gets an advisory. Both keep missionLiteralsOf's order and LITERALS_MAX cap.
 */
export function missionLiteralSetsOf(repoRoot: string, mission: PlanScaffoldMission): { required: string[]; heuristic: string[] } {
  const quoted = new Set(missionTexts(unwrapMission(mission)).flatMap(quotedLiteralsOf))
  const all = missionLiteralsOf(repoRoot, mission)
  return { required: all.filter(literal => quoted.has(literal)), heuristic: all.filter(literal => !quoted.has(literal)) }
}

/**
 * v0.1.17 live gate (run 8): the mission's own words as one text (its texts, its proof commands and
 * the hydrated context file), for the verify probe to tell a red test the mission asks for from one
 * it never mentions.
 */
export function missionCorpusOf(repoRoot: string, mission: PlanScaffoldMission): string {
  const record = unwrapMission(mission)
  const anchor = isRecord(record.outcome_anchor) ? record.outcome_anchor : {}
  // A test named only inside a command line is not asked for (live run 9: Main Chat's own verify
  // filter listed a test red on base); commands, and the "`<cmd>` exits 0" texts that echo them, drop out.
  const commands = missionCommandsOf(mission).sort((a, b) => b.length - a.length)
  const parts = missionTexts(record).map(text => commands.reduce((rest, cmd) => rest.split(cmd).join(' '), text))
  const id = typeof record.mission_id === 'string' ? record.mission_id : typeof record.id === 'string' ? record.id : undefined
  if (id !== undefined && SAFE_ID.test(id) && !id.includes('..')) {
    const context = readCapped(join(repoRoot, '.swarm', 'context', `${id}-context.md`), CONTEXT_MAX_BYTES)
    if (context !== undefined) parts.push(context)
  }
  return parts.join('\n')
}

/** The mission's own verify and proof commands. */
export function missionCommandsOf(mission: PlanScaffoldMission): string[] {
  const record = unwrapMission(mission)
  const anchor = isRecord(record.outcome_anchor) ? record.outcome_anchor : {}
  return [...new Set([...strings(record.verify), ...fieldsOf(anchor.proof_contract, 'cmd')].filter(cmd => cmd.trim() !== ''))]
}

function unwrapMission(mission: PlanScaffoldMission): Record<string, unknown> {
  const record = mission as Record<string, unknown>
  return isRecord(record.mission) ? record.mission : record
}

// ---------------------------------------------------------------------------------------------
// One-way door signals
//
// v0.1.16 audit (W1-A F14, F15, F22): precision first. Tests, harness artifacts and docs are
// excluded before anything else; no signal ever comes from a path alone (path words only scope
// which content checks run); every content check reads code with comments and string bodies
// blanked by a per-family lexer (JS/TS-like `//` `/* */` quotes and templates, sh/yml/py/rb `#`,
// SQL `--` `/* */`). SQL and shell text inside a string literal counts only when the string starts
// with an SQL verb or an rm/git command. Deferred (documented): Python/Ruby file removal, ORM
// calls beyond knex/prisma, deploy tools beyond the listed CLIs, and a new empty migration.

const MONEY_WORDS = new Set(['cents', 'escrow', 'escrows', 'billing', 'payout', 'payouts', 'payment', 'payments', 'refund', 'refunds', 'invoice', 'invoices', 'currency', 'currencies'])
/** Identifier words that mean money inside a compound identifier (feeCents, refundAmount, amount_cents). */
const MONEY_IDENT = new Set(['cent', 'cents', 'fee', 'fees', 'price', 'prices', 'payout', 'payouts', 'refund', 'refunds', 'currency', 'subtotal', 'escrow', 'payment', 'payments'])
/** Words that mean money only in a money-scoped path (amount, balance, total). */
const MONEY_WEAK = new Set(['amount', 'amounts', 'balance', 'balances', 'total', 'totals'])
/** v0.1.16 5a: a path word that makes a production code file a money door by path alone (ledger, account, balance still need content). */
const MONEY_PATH_STRONG = new Set(['escrow', 'escrows', 'payment', 'payments', 'billing', 'payout', 'payouts', 'refund', 'refunds', 'wallet', 'wallets', 'invoice', 'invoices'])
/** Words of a path split at regex word boundaries only (not camelCase): `PaymentIcon.tsx` has none of MONEY_PATH_STRONG. */
const pathSegmentWords = (path: string): string[] => path.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
const MONEY_CONTEXT_PATH = new Set(['ledger', 'ledgers', 'wallet', 'wallets', 'account', 'accounts', 'accounting', 'checkout', 'pricing', 'transaction', 'transactions', 'bank', 'banking'])
const ARITHMETIC = /(?:[\w)\]]\s*(?:[*/%]|\+(?![+=])|-(?![->=]))\s*[\w(]|[\w)\]]\s*[-+*/%]=\s*[\w(]|Math\.(?:floor|round|ceil|trunc)\b)/
const PAYMENT_API = /\b(?:chargeCard|chargeCustomer|chargePayment|refundPayment|capturePayment|createPaymentIntent)\s*\(|\bstripe\s*\.\s*(?:charges|paymentIntents|refunds|transfers|payouts|invoices|subscriptions|checkout)\b|\b(?:paypal|braintree|adyen)\s*\.\s*\w+|\b(?:paymentIntents|charges|refunds|transfers|payouts|checkout\.sessions)\s*\.\s*(?:create|capture|confirm|update)\s*\(/i
/** A balance mutation: `x.balance = ...`, `x.balance -= n`, `balanceCents += n`. */
const BALANCE_MUTATION = /\.\s*balance(?:Cents|_cents)\s*[-+]?=(?![=>])|\bbalance(?:Cents|_cents)\s*[-+]=|(?:\.\s*balances?|\bbalance)\s*[-+]=(?!\s*[\d_.]+\s*(?:[;,)}\]]|$))/im
/** A plain `balance = x` assignment is money only in a money-scoped path (a gauge's `this.balance = 0`, a load balancer's `node.balance += 1` are not). */
const BALANCE_MUTATION_SCOPED = /\.\s*balances?\s*[-+]?=(?![=>])|\bbalance\s*[-+]=/i
/** `ident op= rhs`: a compound assignment (the rhs up to `;`). */
const COMPOUND = /([A-Za-z_$][\w$]*)\s*([-+*])=\s*([^;]*)/g
const IDENT = /[A-Za-z_$][\w$]*/g
/** SQL that is hard to undo: DROP TABLE|DATABASE|SCHEMA|COLUMN, ALTER TABLE .. DROP, TRUNCATE, DELETE FROM. */
const DESTRUCTIVE_SQL = /\bDROP\s+(?:TABLE|DATABASE|SCHEMA|COLUMN)\b|\bALTER\s+TABLE\b[^;]{0,500}?\bDROP\b|\bTRUNCATE\s+TABLE\b|\bTRUNCATE\s+[\w"`.]+(?:\s*,\s*[\w"`.]+)*\s*(?:;|$|\bCASCADE\b|\bRESTART\b)|\bDELETE\s+FROM\s+[\w."`]+(?:\s+(?:AS\s+)?\w+)?\s*(?:;|$|\bWHERE\b|\bUSING\b|\bRETURNING\b)/im
const SQL_BALANCE = /\bUPDATE\s+[\w."`]+\s+SET\b[^;]{0,500}?\bbalance\w*\s*=/i
/** A real DDL/DML statement in a .sql file (a bare SELECT, BEGIN or psql command is not a schema change). */
const SQL_STATEMENT = /^\s*(?:INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|MERGE|REPLACE|RENAME|GRANT|REVOKE|COMMENT\s+ON)\b/im
/** SQL text in a code string: an UPPERCASE keyword first (W1-A r3 F27: 'Delete from cart' is UI text). */
const SQL_STRING = /^\s*(?:SELECT|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|WITH|MERGE|REPLACE)\b/
const SQL_SCHEMA_STRING = /^\s*(?:INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|MERGE|REPLACE|RENAME|GRANT|REVOKE|COMMENT\s+ON)\b/
const SHELL_STRING = /^\s*(?:sudo\s+)?(?:rm|git)\s/
/** ORM / query-builder drops: knex dropTable/dropColumn, prisma deleteMany, prisma migrate reset / --force-reset. */
const DESTRUCTIVE_ORM = /\.\s*drop(?:Table(?:IfExists)?|Column|Schema(?:IfExists)?)\s*\(|\.\s*deleteMany\s*\(|\.\s*sync\s*\(\s*\{[^}]{0,200}\bforce\s*:\s*true\b/
const DESTRUCTIVE_CLI = /\bprisma\s+migrate\s+reset\b|\bprisma\s+db\s+push\b[^\n]*--force-reset\b/
/** Auth code (W1-A F15): token signing, password hashing, HMAC/cipher, session issuance, permission checks. Never a role compare. */
const AUTH = new RegExp(
  [
    /\bjwt\s*\.\s*(?:sign|verify)\s*\(/,
    /\b(?:bcrypt(?:js)?|argon2|scrypt)\s*\.\s*(?:hash\w*|compare\w*|verify|gensalt)\s*\(/,
    /\bcrypto\s*\.\s*(?:scrypt(?:Sync)?|randomBytes|sign|verify|timingSafeEqual|pbkdf2(?:Sync)?)\s*\(/,
    /\bcreate(?:Hmac|Sign|Verify|Cipheriv|Decipheriv)\s*\(/,
    /\btimingSafeEqual\s*\(/,
    /\bpassport\s*\.\s*(?:authenticate|use)\s*\(/,
    /\b(?:issue|sign|mint)(?:Access|Refresh|Session|Auth|Jwt|Api)?Token\s*\(|\b(?:create|generate)(?:Access|Refresh|Session|Auth|Jwt|Api)Token\s*\(|\bcreateSession\s*\(|\bverifyToken\s*\(/,
    /\b(?:has|check|require|assert|ensure)Permissions?\s*\(|\bauthori[sz]e\w*\s*\(|\.\s*permissions\s*\.\s*includes\s*\(/,
    /\b(?:SignJWT|EncryptJWT)\b|\bjwt(?:Verify|Decrypt)\s*\(|\bcrypto\s*\.\s*subtle\s*\.\s*(?:sign|verify)\s*\(/,
    /\b(?:hash|verify|compare|check)_?[Pp]assword\w*\s*\(|\bpassword_(?:hash|verify)\s*\(/,
  ]
    .map(pattern => pattern.source)
    .join('|'),
)
/** A `.cookie(` call whose name (read from the original text) is a session or token cookie. */
const COOKIE_CALL = /\.\s*cookie\s*\(\s*(?=['"`])/g
const SESSION_COOKIE = /^['"`](?:session|sid|token|auth|jwt|access|refresh)/i
/** fs removal calls (the first argument is read from the original text for the build-output exemption). */
const FS_REMOVE = /\b(?:fs(?:\s*\.\s*promises)?|fsp|fsPromises)\s*\.\s*(?:rm|rmdir|unlink)(?:Sync)?\s*\(|\b(?:fs|fse|fsExtra)\s*\.\s*(?:remove|emptyDir)(?:Sync)?\s*\(|\b(?:rmSync|rmdirSync|unlinkSync)\s*\(|\brimraf(?:\s*\.\s*sync|Sync)?\s*\(/g
/** `rm` with flags; the recursive + force pair is checked on the flags, targets read without comments. */
const RM_COMMAND = /\brm\s+((?:-{1,2}[A-Za-z][\w-]*\s+)+)([^\n;&|)]*)/g
const GIT_CLEAN = /\bgit\s+clean\b[^\n;&|]*?\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)\b/
/** Rebuildable build output: removing it is two-way, unless `..` climbs out. */
const BUILD_ARTIFACT = /^(?:\.\/)?(?:dist|build|out|coverage|node_modules|\.cache|\.turbo|\.next|tmp|\.tmp|target)(?:\/.*)?$|(?:^|\/)\*?[\w.-]*\.tsbuildinfo$/
/** Files whose content is read for production deploys: GitHub workflows, .gitlab-ci.yml, scripts/deploy*.sh. */
const DEPLOY_SCOPE = /^\.github\/workflows\/[^/]+\.ya?ml$|^\.gitlab-ci\.ya?ml$|(?:^|\/)scripts\/deploy[^/]*\.sh$/
/** Production environment, release trigger, image push (read with comments blanked, strings kept). */
const DEPLOY_SETTING = [
  /^\s*environment\s*:\s*(['"]?)(?:prod|production|live)\1\s*$/im,
  /^\s*environment\s*:\s*\n\s+name\s*:\s*(['"]?)(?:prod|production|live)\1\s*$/im,
  /^on\s*:.*\brelease\b/m,
  /^\s+release\s*:\s*$/m,
  /^\s+push\s*:\s*true\b/m,
]
/** A deploy or publish command (read with comments and strings blanked, `--dry-run` lines dropped). */
const DEPLOY_COMMAND =
  /\b(?:npm|pnpm|yarn)\s+publish\b|\bgh\s+release\s+create\b|\bdocker\s+push\b|\bkubectl\s+(?:apply|rollout)\b|\bhelm\s+(?:upgrade|install)\b|\bterraform\s+apply\b|\b(?:flyctl|fly)\s+deploy\b|\bgh-action-pypi-publish\b|\btwine\s+upload\b|\bcargo\s+publish\b|\baws\s+s3\s+(?:sync|cp)\b[^\n]*\bs3:\/\/[\w.-]*prod|\b(?:vercel|netlify\s+deploy)\b[^\n]*--prod\b|\bdeploy\.sh\b|\bwrangler\s+(?:deploy|publish)\b|\bgcloud\b[^\n]*\bdeploy\b|\b(?:serverless|sls)\s+deploy\b|\bgit\s+push\s+heroku\b/
/** Migration API calls (knex, Sequelize queryInterface, Rails, alembic op.*): a migration-path code file needs one (W1-A r3 F26). */
const SCHEMA_API =
  /\b(?:queryInterface|knex\s*\.\s*schema|schema\s*\.\s*(?:create|table|alter|drop|rename)\w*)\b|\.\s*(?:createTable|dropTable|addColumn|removeColumn|dropColumn|alterTable|renameColumn|renameTable|createIndex|addIndex|removeIndex|dropIndex|changeColumn|addConstraint|createSchema)\s*\(|\bop\s*\.\s*(?:create|drop|add|alter|rename|execute|batch|bulk)\w*\s*\(|\b(?:create_table|drop_table|add_column|remove_column|rename_column|change_column|add_index|remove_index|add_foreign_key|change_table|alter_column)\b|\bexecute\s*\(?\s*(?:['"]|<<)/
const SCHEMA_SCOPE = /(?:^|\/)migrations?\/|(?:^|\/)prisma\/(?:schema\/)?[^/]+\.prisma$|(?:^|\/)db\/migrate\/[^/]+\.rb$|(?:^|\/)alembic\/versions\/[^/]+\.py$/i
const JS_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i
const SHELL_FILE = /\.(?:sh|bash|zsh|ksh|ya?ml|mk)$|(?:^|\/)(?:Makefile|GNUmakefile|Dockerfile[^/]*|Containerfile|justfile|Procfile)$/i
/** Docs: never a door (extensionless README/CHANGELOG/LICENSE/NOTICE too). */
const DOC_PATH = /\.(?:md|mdx|markdown|txt|rst|adoc)$|(?:^|\/)(?:README|CHANGELOG|LICENSE|LICENCE|NOTICE|COPYING|AUTHORS)$/i
const C_FAMILY = /\.(?:[cm]?[jt]sx?|java|kts?|cs|rs|swift|scala|go|php|prisma|vue|svelte|c|cc|cpp|h|hpp|dart|groovy|gradle)$/i
const HASH_FAMILY = /\.(?:sh|bash|zsh|ksh|ya?ml|py|rb|toml|pl|mk|tf|cfg|conf|ini|env)$|(?:^|\/)(?:Makefile|GNUmakefile|Dockerfile[^/]*|Containerfile|justfile|Procfile|Gemfile|Rakefile)$|(?:^|\/)[^/.]+$/i

const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
const wordsOf = (text: string): string[] => text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(word => word !== '')

type Lexed = {
  /** Comments and string bodies blanked (quote marks and newlines kept: offsets match the original). */
  code: string
  /** Comments blanked, strings kept. */
  bare: string
  /** [start, end) of every string body. */
  strings: [number, number][]
}

/**
 * v0.1.16 audit (W1-A F15a): a length-preserving lexer per family. `c`: `//`, `/* *\/`, quotes
 * (to end of line) and templates (whose `${}` stays code). `hash`: `#` at a word start, quotes
 * opening after a non-word char (Python prefixes and triple quotes too). `sql`: `--`, `/* *\/`, '…'.
 */
function lex(path: string, content: string): Lexed {
  const family = /\.sql$/i.test(path) ? 'sql' : C_FAMILY.test(path) ? 'c' : HASH_FAMILY.test(path) ? 'hash' : 'none'
  if (family === 'none') return { code: content, bare: content, strings: [] }
  const code = content.split('')
  const bare = content.split('')
  const strings: [number, number][] = []
  const n = content.length
  const blank = (out: string[], from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '
  }
  const comment = (from: number, to: number) => {
    blank(code, from, to)
    blank(bare, from, to)
  }
  const body = (from: number, to: number) => {
    if (to > from) strings.push([from, to])
    blank(code, from, to)
  }
  const lineEnd = (from: number) => {
    const at = content.indexOf('\n', from)
    return at === -1 ? n : at
  }
  // Templates: a stack of `${` brace depths; a `}` at depth 0 returns to the template body.
  const braces: number[] = []
  let i = 0
  const template = (start: number): number => {
    let k = start
    while (k < n) {
      const ch = content[k]
      if (ch === '\\') k += 2
      else if (ch === '`') {
        body(start, k)
        return k + 1
      } else if (ch === '$' && content[k + 1] === '{') {
        body(start, k)
        braces.push(0)
        return k + 2
      } else k++
    }
    body(start, n)
    return n
  }
  // Regex literals (JS/TS only): after an operator or opener, not after a word, `)`, `]` or `}`.
  const regexOk = family === 'c' && /\.(?:[cm]?[jt]sx?|vue|svelte)$/i.test(path)
  const regexStartsAt = (at: number): boolean => {
    let k = at - 1
    while (k >= 0 && /\s/.test(code[k] as string)) k--
    if (k < 0) return true
    const c = code[k] as string
    if ('(,=:[!&|?{;'.includes(c)) return true
    return /[\w$]/.test(c) && /(?:^|[^\w$])(?:return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await)$/.test(code.slice(Math.max(0, k - 8), k + 1).join(''))
  }
  const regexEnd = (at: number): number => {
    let k = at + 1
    let inClass = false
    while (k < n) {
      const c = content[k] as string
      if (c === '\n') return -1
      if (c === '\\') k += 2
      else if (c === '[') (inClass = true), k++
      else if (c === ']') (inClass = false), k++
      else if (c === '/' && !inClass) {
        k++
        while (k < n && /[a-z]/i.test(content[k] as string)) k++
        return k
      } else k++
    }
    return -1
  }
  while (i < n) {
    const ch = content[i] as string
    const next = content[i + 1]
    if (family !== 'hash' && ch === '/' && next === '*') {
      const end = content.indexOf('*/', i + 2)
      const stop = end === -1 ? n : end + 2
      comment(i, stop)
      i = stop
    } else if ((family === 'c' && ch === '/' && next === '/') || (family === 'sql' && ch === '-' && next === '-')) {
      const stop = lineEnd(i)
      comment(i, stop)
      i = stop
    } else if (family === 'hash' && ch === '#' && (i === 0 || /\s/.test(content[i - 1] as string))) {
      const stop = lineEnd(i)
      comment(i, stop)
      i = stop
    } else if (family === 'c' && ch === '/' && regexOk && regexStartsAt(i)) {
      const end = regexEnd(i)
      if (end === -1) i++
      else {
        blank(code, i, end)
        i = end
      }
    } else if (family === 'c' && ch === '`') {
      i = template(i + 1)
    } else if (family === 'c' && braces.length > 0 && (ch === '{' || ch === '}')) {
      const depth = braces.length - 1
      if (ch === '{') braces[depth] = (braces[depth] as number) + 1
      else if (braces[depth] === 0) {
        braces.pop()
        i = template(i + 1)
        continue
      } else braces[depth] = (braces[depth] as number) - 1
      i++
    } else if ((ch === "'" || ch === '"') && (family !== 'sql' || ch === "'") && (family !== 'hash' || i === 0 || !/[\w$]/.test(content[i - 1] as string) || /(?:^|[^\w$])[rRbBfFuU]{1,2}$/.test(content.slice(Math.max(0, i - 3), i)))) {
      const triple = family === 'hash' && content.startsWith(ch.repeat(3), i)
      const open = triple ? 3 : 1
      let k = i + open
      const limit = triple || family === 'sql' ? n : lineEnd(i)
      while (k < limit) {
        if (content[k] === '\\' && family !== 'sql') k += 2
        else if (triple ? content.startsWith(ch.repeat(3), k) : content[k] === ch) break
        else k++
      }
      const end = Math.min(k, limit)
      body(i + open, end)
      i = end < limit ? end + open : limit
    } else i++
  }
  return { code: code.join(''), bare: bare.join(''), strings }
}

/** A removal target is rebuildable build output (and does not climb out with `..`). */
const isBuildOutput = (target: string): boolean => {
  const clean = target.replace(/^["'`]|["'`]$/g, '').replace(/\/+$/, '')
  return clean !== '' && !clean.split('/').includes('..') && BUILD_ARTIFACT.test(clean)
}

/** Shell text: `rm` with recursive + force flags on anything but build output, or `git clean -f`. */
function shellRemoves(code: string, bare: string): boolean {
  if (GIT_CLEAN.test(code)) return true
  for (const hit of code.matchAll(RM_COMMAND)) {
    const flags = hit[1] ?? ''
    if (!/(?:^|\s)-[a-zA-Z]*[rR]|--recursive\b/.test(flags) || !/(?:^|\s)-[a-zA-Z]*f|--force\b/.test(flags)) continue
    const from = (hit.index ?? 0) + hit[0].length - (hit[2] ?? '').length
    const targets = bare.slice(from, (hit.index ?? 0) + hit[0].length).trim().split(/\s+/).filter(target => target !== '')
    if (targets.length === 0 || targets.some(target => !isBuildOutput(target))) return true
  }
  return false
}

/** An fs removal call whose first argument is not a build-output string literal. */
function codeRemoves(lexed: Lexed, content: string): boolean {
  for (const hit of lexed.code.matchAll(FS_REMOVE)) {
    const literal = /^\s*(['"`])([^'"`$\n]*)\1/.exec(content.slice((hit.index ?? 0) + hit[0].length))
    if (literal === null || !isBuildOutput(literal[2] as string)) return true
  }
  return false
}

const AUTH_MODULE = /^(?:jsonwebtoken|jose|bcrypt|bcryptjs|argon2|passport(?:-[\w.-]+)?|next-auth(?:\/[\w./-]*)?)$/
const FS_MODULE = /^(?:node:)?fs(?:\/promises)?$/
const FS_REMOVERS = new Set(['rm', 'rmdir', 'unlink'])
const FSX_REMOVERS = new Set(['remove', 'removeSync', 'emptyDir', 'emptyDirSync'])
const MODULE_REF = /\bfrom\s*(['"])|\brequire\s*\(\s*(['"])|\bimport\s*\(\s*(['"])|\bimport\s*(['"])/g
const NAMED_IMPORT = /\bimport\s+(type\s+)?\{([^}]{0,4096})\}\s*from\s*(['"])|\b(?:const|let|var)\s*\{([^}]{0,4096})\}\s*=\s*(?:await\s+)?(?:require\s*\(|import\s*\()\s*(['"])/g
const SPAWN_CALL = /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*(['"])/g
/**
 * The `rm` argv right after a SPAWN_CALL hit, read in place (sticky, no slice) and capped, so a long
 * line of unclosed `spawnSync('rm', [` calls scans in linear time (v0.1.16 W1-A r4 F31: 25 s before).
 */
const SPAWN_RM_ARGV = /rm['"]\s{0,64},\s{0,64}\[([^\]\n]{0,2000})\]/y

/** The module name after an opening quote at `at`, read from the original text (the lexer blanks it in `code`). */
const moduleAt = (content: string, at: number): string => {
  const end = content.indexOf(content[at - 1] as string, at)
  return content.slice(at, end === -1 ? at : Math.min(end, at + 120))
}

/** A (non type-only) import or require of an auth library; the module name is read before strings are masked. */
function authModuleImported(lexed: Lexed, content: string): boolean {
  const { code } = lexed
  for (const hit of code.matchAll(MODULE_REF)) {
    const at = (hit.index ?? 0) + hit[0].length
    if (!AUTH_MODULE.test(moduleAt(content, at))) continue
    if (hit[0].startsWith('from')) {
      const head = code.slice(Math.max(0, at - 4096), at)
      if (/^(?:import|export)\s+type\b/.test(head.slice(Math.max(head.lastIndexOf('import'), head.lastIndexOf('export'))))) continue
    }
    return true
  }
  return false
}

/** Local names of `rm`/`rmdir`/`unlink` (fs) and `remove`/`emptyDir(Sync)` (fs-extra) imported by name. */
function importedRemovers(lexed: Lexed, content: string): string[] {
  const names: string[] = []
  for (const hit of lexed.code.matchAll(NAMED_IMPORT)) {
    if (hit[1] !== undefined) continue
    const at = (hit.index ?? 0) + hit[0].length
    const module = moduleAt(content, at)
    const removers = FS_MODULE.test(module) ? FS_REMOVERS : module === 'fs-extra' ? FSX_REMOVERS : undefined
    if (removers === undefined) continue
    for (const item of (hit[2] ?? hit[4] ?? '').split(',')) {
      const parts = /^\s*(\w+)\s*(?:(?:as|:)\s*(\w+))?\s*$/.exec(item)
      if (parts !== null && removers.has(parts[1] as string)) names.push((parts[2] ?? parts[1]) as string)
    }
  }
  return names
}

/** A call of an imported remover whose first argument is not a build-output string literal. */
function importedRemoves(lexed: Lexed, content: string): boolean {
  const names = [...new Set(importedRemovers(lexed, content))]
  if (names.length === 0) return false
  for (const hit of lexed.code.matchAll(new RegExp(`(?<![\\w$.])(?:${names.join('|')})\\s*\\(`, 'g'))) {
    const literal = /^\s*(['"`])([^'"`$\n]*)\1/.exec(content.slice((hit.index ?? 0) + hit[0].length))
    if (literal === null || !isBuildOutput(literal[2] as string)) return true
  }
  return false
}

/** `spawnSync('rm', ['-rf', dir])`: the argv is read from the original text and judged as an rm command. */
function spawnRemoves(lexed: Lexed, content: string): boolean {
  for (const hit of lexed.code.matchAll(SPAWN_CALL)) {
    SPAWN_RM_ARGV.lastIndex = (hit.index ?? 0) + hit[0].length
    const args = SPAWN_RM_ARGV.exec(content)
    if (args === null) continue
    const words = (args[1] as string).split(',').map(item => item.trim()).filter(item => item !== '').map(item => /^(['"`])(.*)\1$/.exec(item)?.[2] ?? '$arg')
    const text = `rm ${words.join(' ')}`
    if (shellRemoves(text, text)) return true
  }
  return false
}

/** Schema change: a .sql file with a real DDL/DML statement, or a migration-path file with SQL strings or migration API calls (a path alone never counts). */
function schemaOf(path: string, content: string, lexed: Lexed, quoted: string[]): boolean {
  if (/\.sql$/i.test(path)) return SQL_STATEMENT.test(lexed.code)
  if (!SCHEMA_SCOPE.test(path)) return false
  if (/\.prisma$/i.test(path)) return /^\s*(?:model|enum|datasource)\s+\w+/m.test(lexed.code)
  if (!CODE_FILE.test(path)) return false
  return SCHEMA_API.test(lexed.code) || quoted.some(text => SQL_SCHEMA_STRING.test(text))
}

/** A weak money word (total, balance, amount) changed by a compound assignment whose rhs is not a bare number (`total += 1` is a counter). */
function weakMutation(line: string): boolean {
  for (const hit of line.matchAll(COMPOUND)) {
    if (/^[\d_.]+\s*[,)}\]]*$/.test((hit[3] ?? '').trim())) continue
    if (wordsOf(hit[1] as string).some(word => MONEY_WEAK.has(word))) return true
  }
  return false
}

/**
 * v0.1.16 audit (W1-A r3 F24): `scope` 2 is a money path (payments/, refund.ts: any money or weak
 * word in arithmetic), 1 a money-context path (ledger/, accounts/: a money identifier in arithmetic,
 * or a weak word changed by a compound assignment of a non-literal), 0 no money path (a compound
 * identifier with a money word in arithmetic).
 */
function moneyLine(line: string, scope: 0 | 1 | 2): boolean {
  if (scope === 1 && weakMutation(line)) return true
  if (!ARITHMETIC.test(line)) return false
  return (line.match(IDENT) ?? []).some(ident => {
    if (/^[A-Z][a-z]/.test(ident)) return false // a type or class name (TierSubtotal), not a value
    const words = wordsOf(ident)
    if (scope === 2) return words.some(word => MONEY_IDENT.has(word) || MONEY_WEAK.has(word))
    if (scope === 1) return words.some(word => MONEY_IDENT.has(word))
    return words.length > 1 && words.some(word => MONEY_IDENT.has(word))
  })
}

/**
 * v0.1.16 audit (W1-A r2): a repo file's hard-to-reverse signals from its content (the first
 * IMPORT_READ_MAX_BYTES), as oneWaySignalsOf scans them; an unreadable file has none. Used by
 * plan_waves and SpawnGate alike, so the door check judges the same text in both.
 */
export function repoOneWaySignals(root: string): (path: string) => string[] {
  return path => {
    let content = ''
    try {
      content = readFilePrefix(join(root, ...path.split('/')), IMPORT_READ_MAX_BYTES).toString('utf8')
    } catch {
      content = ''
    }
    return oneWaySignalsOf(path, content)
  }
}

/**
 * Hard-to-reverse signals of one file from its content; empty means two-way. v0.1.16 audit (W1-A
 * F14, F15, F22): tests, verify/** and .swarm/**
 * artifacts and docs are always two-way; content checks see code only. The one path-alone signal
 * (5a): a production code file (no .d.ts) with a strong money word (MONEY_PATH_STRONG) as a whole
 * word of a path segment (split at non-alphanumerics, not camelCase) is `money`, even empty or new; weak words (ledger, account, balance) need content.
 */
export function oneWaySignalsOf(path: string, content: string): string[] {
  return oneWaySignalDetail(path, content).signals
}

/**
 * v0.1.16 P2-5: the signals that still make a behavior-preserving `refactor` playbook task a
 * one-way door: settlement money (a payment API, a balance mutation or UPDATE, a strong money
 * path such as escrow/), schema migrations, auth, destructive data and prod deploy. Money that is
 * only arithmetic (a `cents` line in a pricing function) is reversible by a revert there.
 */
export const REFACTOR_ONE_WAY_SIGNALS: readonly string[] = ['money', 'schema', 'auth', 'destructive-db', 'prod-deploy']

export function refactorDoorSignalsOf(path: string, content: string): string[] {
  const { signals, settlement } = oneWaySignalDetail(path, content)
  return signals.filter(signal => REFACTOR_ONE_WAY_SIGNALS.includes(signal) && (signal !== 'money' || settlement))
}

/** repoOneWaySignals for a refactor-playbook task (refactorDoorSignalsOf over the same prefix). */
export function repoRefactorDoorSignals(root: string): (path: string) => string[] {
  return path => {
    let content = ''
    try {
      content = readFilePrefix(join(root, ...path.split('/')), IMPORT_READ_MAX_BYTES).toString('utf8')
    } catch {
      content = ''
    }
    return refactorDoorSignalsOf(path, content)
  }
}

function oneWaySignalDetail(path: string, content: string): { signals: string[]; settlement: boolean } {
  if (TEST_PATH.test(path) || ARTIFACT_PATH.test(path) || DOC_PATH.test(path)) return { signals: [], settlement: false }
  const lexed = lex(path, content)
  const { code, bare } = lexed
  const isCode = CODE_FILE.test(path) || /\.(?:vue|svelte)$/i.test(path)
  const pathMoney = isCode && !/\.d\.[cm]?ts$/i.test(path) && pathSegmentWords(path).some(word => MONEY_PATH_STRONG.has(word))
  if (code.trim() === '') return pathMoney ? { signals: ['money'], settlement: true } : { signals: [], settlement: false }
  const isSql = /\.sql$/i.test(path)
  const isJs = JS_FILE.test(path)
  const quoted = lexed.strings.map(([from, to]) => content.slice(from, to))
  const sqlText = [...(isSql ? [code] : []), ...(isCode ? quoted.filter(text => SQL_STRING.test(text)) : [])].join('\n;\n')
  const shellCode = SHELL_FILE.test(path) ? [{ code, bare }] : []
  if (isCode) for (const text of quoted.filter(text => SHELL_STRING.test(text))) shellCode.push({ code: text, bare: text })
  const manifest = posix.basename(path) === 'package.json' ? jsonOf(content) : undefined
  if (isRecord(manifest) && isRecord(manifest.scripts)) for (const script of Object.values(manifest.scripts)) if (typeof script === 'string') shellCode.push({ code: script, bare: script })

  const out: string[] = []
  const pathWords = wordsOf(path)
  const scope: 0 | 1 | 2 = pathWords.some(word => MONEY_WORDS.has(word)) ? 2 : pathWords.some(word => MONEY_CONTEXT_PATH.has(word)) ? 1 : 0
  const settlement = pathMoney || SQL_BALANCE.test(sqlText) || (isCode && (PAYMENT_API.test(code) || BALANCE_MUTATION.test(code) || (scope > 0 && BALANCE_MUTATION_SCOPED.test(code))))
  if (settlement || (isCode && code.split('\n').some(line => moneyLine(line, scope)))) out.push('money')
  if (schemaOf(path, content, lexed, quoted)) out.push('schema')
  if (isCode && (AUTH.test(code) || (isJs && authModuleImported(lexed, content)) || [...code.matchAll(COOKIE_CALL)].some(hit => SESSION_COOKIE.test(content.slice((hit.index ?? 0) + hit[0].length))))) out.push('auth')
  if (isRecord(manifest) && (manifest.exports !== undefined || manifest.main !== undefined)) out.push('public-exports')
  if ((isCode && (codeRemoves(lexed, content) || (isJs && (importedRemoves(lexed, content) || spawnRemoves(lexed, content))))) || shellCode.some(shell => shellRemoves(shell.code, shell.bare))) out.push('destructive-fs')
  if (DESTRUCTIVE_SQL.test(sqlText) || (isCode && DESTRUCTIVE_ORM.test(code)) || shellCode.some(shell => DESTRUCTIVE_CLI.test(shell.code))) out.push('destructive-db')
  if (DEPLOY_SCOPE.test(path)) {
    const commands = code.split('\n').filter(line => !/--dry-run\b/.test(line)).join('\n')
    if (DEPLOY_SETTING.some(pattern => pattern.test(bare)) || DEPLOY_COMMAND.test(commands)) out.push('prod-deploy')
  }
  // A money door is settlement (stays one-way for a refactor) when it is a payment API, a balance
  // mutation or UPDATE, a strong money path, or code naming a strong money word (computeEscrowFee);
  // price arithmetic alone (calculateDiscount) is not.
  return { signals: out, settlement: settlement || (out.includes('money') && isCode && wordsOf(code).some(word => MONEY_PATH_STRONG.has(word))) }
}

// ---------------------------------------------------------------------------------------------
// Walk + in-memory reader (probes hit a Set, never the disk)

type Walk = { files: string[]; fileSet: Set<string>; dirs: Set<string> }

function walkRepo(repoRoot: string): Walk {
  const files: string[] = []
  const dirs = new Set<string>([''])
  const queue: string[] = ['']
  let entries = 0
  while (queue.length > 0 && entries < WALK_MAX_ENTRIES) {
    const dir = queue.shift() as string
    let list
    try {
      list = readdirSync(dir === '' ? repoRoot : join(repoRoot, dir), { withFileTypes: true })
    } catch {
      continue
    }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of list) {
      if (++entries > WALK_MAX_ENTRIES) break
      const rel = dir === '' ? entry.name : `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        dirs.add(rel)
        queue.push(rel)
      } else if (entry.isFile()) files.push(rel)
    }
  }
  return { files, fileSet: new Set(files), dirs }
}

class WalkReader implements RepoReader {
  readonly source = 'working_tree' as const
  constructor(
    private readonly root: string,
    private readonly walk: Walk,
  ) {}
  inspect(path: string): EntryKind {
    return this.walk.fileSet.has(path) ? 'file' : this.walk.dirs.has(path) ? 'directory' : 'missing'
  }
  probe(path: string): EntryKind | 'unsafe' {
    return this.inspect(path)
  }
  read(path: string): Buffer {
    return readFilePrefix(join(this.root, path), READ_MAX_BYTES)
  }
  listFiles(dir: string): string[] {
    const prefix = dir === '' ? '' : `${dir}/`
    return this.walk.files.filter(file => file.startsWith(prefix) && !file.slice(prefix.length).includes('/'))
  }
}

/**
 * v0.1.16 audit (W1-A F16): the seam check's reader. No walk: every probe asks the disk through
 * WorkingTreeReader (realpath containment, never .swarm/ or .git/), reads are capped at
 * IMPORT_READ_MAX_BYTES.
 */
class DiskReader implements RepoReader {
  readonly source = 'working_tree' as const
  private readonly tree: WorkingTreeReader
  constructor(private readonly root: string) {
    this.tree = new WorkingTreeReader(root)
  }
  inspect(path: string): EntryKind {
    return this.tree.inspect(path)
  }
  probe(path: string): EntryKind | 'unsafe' {
    return this.tree.probe(path)
  }
  read(path: string): Buffer {
    return readFilePrefix(join(this.root, path), IMPORT_READ_MAX_BYTES)
  }
  listFiles(dir: string): string[] {
    return this.tree.listFiles(dir)
  }
}

// ---------------------------------------------------------------------------------------------
// package.json `imports` (#subpath maps)

type SubpathMap = { pattern: string; target: string }[]

function subpathTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(subpathTarget).find(item => item !== undefined)
  if (isRecord(value)) {
    for (const key of ['import', 'node', 'default', 'require']) {
      const hit = subpathTarget(value[key])
      if (hit !== undefined) return hit
    }
  }
  return undefined
}

function readSubpathMap(reader: RepoReader, dir: string): SubpathMap | undefined {
  const name = dir === '' ? 'package.json' : `${dir}/package.json`
  if (reader.probe(name) !== 'file') return undefined
  let manifest: unknown
  try {
    manifest = parseJsonc(reader.read(name).toString('utf8'))
  } catch {
    return undefined
  }
  if (!isRecord(manifest) || !isRecord(manifest.imports)) return undefined
  const out: SubpathMap = []
  for (const [pattern, value] of Object.entries(manifest.imports)) {
    const target = subpathTarget(value)
    if (pattern.startsWith('#') && target !== undefined && target.startsWith('./')) out.push({ pattern, target: posix.normalize(posix.join(dir === '' ? '.' : dir, target)) })
  }
  return out
}

function resolveSubpath(reader: RepoReader, map: SubpathMap, spec: string): string | undefined {
  for (const { pattern, target } of map) {
    let base: string | undefined
    const star = pattern.indexOf('*')
    if (star === -1) base = spec === pattern ? target : undefined
    else {
      const head = pattern.slice(0, star)
      const tail = pattern.slice(star + 1)
      if (spec.startsWith(head) && spec.endsWith(tail) && spec.length >= head.length + tail.length) {
        base = target.replace('*', spec.slice(head.length, spec.length - tail.length))
      }
    }
    if (base === undefined || base.startsWith('..')) continue
    const hit = jsCandidates(base, false).find(candidate => reader.probe(candidate) === 'file')
    if (hit !== undefined) return hit
  }
  return undefined
}

const HASH_SPECIFIER = /\b(?:from\s*|import\s*\(\s*|import\s*|require\s*\(\s*)(['"])(#[^'"\r\n]+)\1/g

function nearestPackageDir(reader: RepoReader, file: string): string | undefined {
  let dir = posix.dirname(file) === '.' ? '' : posix.dirname(file)
  for (;;) {
    if (reader.probe(dir === '' ? 'package.json' : `${dir}/package.json`) === 'file') return dir
    if (dir === '') return undefined
    dir = posix.dirname(dir) === '.' ? '' : posix.dirname(dir)
  }
}

// ---------------------------------------------------------------------------------------------
// Topology

const JS_EXPORT_LIST = /\bexport\s*\{([^}]*)\}/g

function exportsOf(path: string, text: string): string[] {
  const out: string[] = []
  const language = languageOf(path)
  if (language === 'js') {
    for (const hit of text.matchAll(EXPORT_NAME)) out.push(hit[1] as string)
    for (const hit of text.matchAll(JS_EXPORT_LIST)) {
      for (const part of (hit[1] as string).split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim() ?? ''
        if (/^[A-Za-z_$][\w$]*$/.test(name)) out.push(name)
      }
    }
  } else if (language === 'python') {
    for (const hit of text.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z]\w*)/gm)) out.push(hit[1] as string)
  } else if (language === 'go') {
    for (const hit of text.matchAll(/^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)/gm)) out.push(hit[1] as string)
  } else if (language === 'php') {
    for (const hit of text.matchAll(/^\s*(?:final\s+|abstract\s+)?(?:class|interface|trait|enum|function)\s+([A-Za-z_]\w*)/gm)) out.push(hit[1] as string)
  }
  return [...new Set(out)].slice(0, EXPORTS_PER_FILE_MAX)
}

function lineCount(text: string): number {
  if (text === '') return 0
  const parts = text.split('\n').length
  return text.endsWith('\n') ? parts - 1 : parts
}

function scopeSeeds(walk: Walk, scope: string[]): string[] {
  const sources = walk.files.filter(file => SOURCE_FILE.test(file) && !TEST_PATH.test(file))
  if (scope.length === 0) return sources
  const prefixes = scope.map(item => item.replace(/^\.\//, '').replace(/:\d+(?:-\d+)?$/, '').replace(/\/+$/, ''))
  return sources.filter(file => prefixes.some(prefix => prefix === '' || prefix === '.' || file === prefix || file.startsWith(`${prefix}/`)))
}

type ImportScan = { reader: RepoReader; config: ReturnType<typeof loadImportConfig>; subpathMaps: Map<string, SubpathMap | undefined> }

function importScanOf(reader: RepoReader): ImportScan {
  return { reader, config: loadImportConfig(reader), subpathMaps: new Map() }
}

const SFC_SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi

/**
 * A Vue / Svelte SFC's `<script>` blocks as one JS/TS text and the pseudo importer that scans it
 * (same directory, `.ts` when a block says lang="ts"), so specifiers resolve as from the SFC.
 */
function sfcScriptOf(file: string, text: string): { importer: string; text: string } {
  const blocks = [...text.matchAll(SFC_SCRIPT)]
  const ts = blocks.some(block => /\blang\s*=\s*['"]?ts/i.test(block[1] ?? ''))
  return { importer: `${file}${ts ? '.ts' : '.js'}`, text: blocks.map(block => block[2] ?? '').join('\n;\n') }
}

/** 1-hop local imports of one file: relative, tsconfig/jsconfig paths, PSR-4, go.mod, Python, package.json `#subpath`. */
function importsOfText(scan: ImportScan, file: string, text: string): string[] {
  const { reader, config, subpathMaps } = scan
  // v0.1.16 audit (W1-A F16): the whole file is scanned (a statement split over lines is whole).
  const sfc = /\.(?:vue|svelte)$/i.test(file) ? sfcScriptOf(file, text) : undefined
  const importer = sfc?.importer ?? file
  const importText = sfc?.text ?? text
  const isJs = languageOf(importer) === 'js'
  let imports: string[] = []
  try {
    imports = scanLocalImports(reader, importer, importText, config).filter(target => target !== file)
  } catch {
    imports = []
  }
  if (isJs && importText.includes('#')) {
    const dir = nearestPackageDir(reader, file)
    if (dir !== undefined) {
      if (!subpathMaps.has(dir)) subpathMaps.set(dir, readSubpathMap(reader, dir))
      const map = subpathMaps.get(dir)
      if (map !== undefined && map.length > 0) {
        const stripped = stripComments(importText, 'js')
        for (const hit of stripped.matchAll(HASH_SPECIFIER)) {
          const target = resolveSubpath(reader, map, hit[2] as string)
          if (target !== undefined && target !== file) imports.push(target)
        }
      }
    }
  }
  return [...new Set(imports)]
}

/**
 * v0.1.16 audit: the 1-hop import lookup plan-check follows for seams (P0-1a). W1-A F16: no repo
 * walk; only the asked (edited) file is read, whole up to IMPORT_READ_MAX_BYTES, and each specifier
 * is resolved by probing the disk: relative, package.json `#subpath`, tsconfig/jsconfig paths
 * (extends chain, references), PSR-4, go.mod, Python, and Vue/Svelte `<script>` blocks. Not
 * followed (documented): workspace packages, a package's own name, other languages. Test files are
 * never import targets; an unknown or unreadable file imports nothing.
 */
export function repoImportsOf(repoRoot: string): (path: string) => string[] {
  let scan: ImportScan | null | undefined
  const cache = new Map<string, string[]>()
  return (path: string) => {
    const file = path.replace(/^\.\//, '').replace(/:\d+(?:-\d+)?$/, '')
    const hit = cache.get(file)
    if (hit !== undefined) return hit
    if (scan === undefined) {
      try {
        scan = importScanOf(new DiskReader(realpathSync(repoRoot)))
      } catch {
        scan = null
      }
    }
    let imports: string[] = []
    if (scan !== null && scan.reader.probe(file) === 'file') {
      const text = readCapped(join(repoRoot, file), IMPORT_READ_MAX_BYTES)
      if (text !== undefined) imports = importsOfText(scan, file, text).filter(target => !TEST_PATH.test(target))
    }
    cache.set(file, imports)
    return imports
  }
}

function buildTopology(repoRoot: string, walk: Walk, scope: string[], texts: Map<string, string>): PlanTopology {
  const scan = importScanOf(new WalkReader(repoRoot, walk))
  const importsOf = new Map<string, string[]>()
  const queue = scopeSeeds(walk, scope)
  const queued = new Set(queue)
  while (queue.length > 0 && importsOf.size < SCAN_MAX_FILES) {
    const file = queue.shift() as string
    const text = readCapped(join(repoRoot, file), READ_MAX_BYTES) ?? ''
    texts.set(file, text)
    const imports = importsOfText(scan, file, text).filter(target => !TEST_PATH.test(target))
    importsOf.set(file, imports)
    for (const target of imports) {
      if (!queued.has(target) && SOURCE_FILE.test(target)) {
        queued.add(target)
        queue.push(target)
      }
    }
  }
  const importedBy = new Map<string, number>()
  for (const imports of importsOf.values()) for (const target of imports) importedBy.set(target, (importedBy.get(target) ?? 0) + 1)
  const files: TopologyFile[] = []
  for (const [path, imports] of importsOf) {
    const text = texts.get(path) ?? ''
    const imported = (importedBy.get(path) ?? 0) > 0
    const layer: TopologyLayer = imported && imports.length === 0 ? 'core' : imported ? 'seam' : 'leaf'
    files.push({ path, lines: lineCount(text), exports: exportsOf(path, text), imports, layer })
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return {
    files,
    waves: { core: files.filter(file => file.layer === 'core').map(file => file.path), later: files.filter(file => file.layer !== 'core').map(file => file.path) },
  }
}

// ---------------------------------------------------------------------------------------------
// Narrowing tools

function readJson(abs: string): Record<string, unknown> | undefined {
  const text = readCapped(abs, READ_MAX_BYTES)
  if (text === undefined) return undefined
  try {
    const value = parseJsonc(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

function narrowingToolsOf(repoRoot: string, walk: Walk): string[] {
  const has = (path: string) => walk.fileSet.has(path)
  const pkg = has('package.json') ? readJson(join(repoRoot, 'package.json')) : undefined
  const deps = new Set<string>()
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const block = pkg?.[key]
    if (isRecord(block)) for (const name of Object.keys(block)) deps.add(name)
  }
  const scripts = isRecord(pkg?.scripts) ? Object.values(pkg.scripts).filter((item): item is string => typeof item === 'string').join('\n') : ''
  const composer = has('composer.json') ? readJson(join(repoRoot, 'composer.json')) : undefined
  const composerDeps = new Set<string>()
  for (const key of ['require', 'require-dev']) {
    const block = composer?.[key]
    if (isRecord(block)) for (const name of Object.keys(block)) composerDeps.add(name)
  }
  const pyproject = has('pyproject.toml') ? (readCapped(join(repoRoot, 'pyproject.toml'), READ_MAX_BYTES) ?? '') : ''
  const out: string[] = []
  if (has('tsconfig.json') || deps.has('typescript') || /\btsc\b/.test(scripts)) out.push('tsc --noEmit')
  if (has('biome.json') || has('biome.jsonc') || deps.has('@biomejs/biome') || /\bbiome\b/.test(scripts)) out.push('biome check')
  if (deps.has('eslint') || /\beslint\b/.test(scripts) || walk.files.some(file => /^(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.\w+)?)$/.test(file))) out.push('eslint')
  if (composerDeps.has('phpstan/phpstan') || has('phpstan.neon') || has('phpstan.neon.dist')) out.push('phpstan')
  if (has('go.mod')) out.push('go vet')
  if (has('ruff.toml') || has('.ruff.toml') || /\bruff\b/.test(pyproject)) out.push('ruff')
  return out
}

// ---------------------------------------------------------------------------------------------
// The scaffold

export function preparePlanScaffold(repoRoot: string, mission: PlanScaffoldMission): PlanScaffold {
  const record = unwrapMission(mission)
  const scope = [...strings(record.scope), ...strings(record.files)]
  const walk = walkRepo(repoRoot)
  const texts = new Map<string, string>()
  const topology = buildTopology(repoRoot, walk, scope, texts)

  const candidates = new Set<string>(topology.files.map(file => file.path))
  for (const file of walk.files) {
    if (candidates.size >= SCAN_MAX_FILES + ONE_WAY_MAX) break
    if (DEPLOY_SCOPE.test(file) || file === 'package.json' || SCHEMA_SCOPE.test(file) || /\.sql$/i.test(file)) candidates.add(file)
  }
  const prefixes = scope.map(item => item.replace(/^\.\//, '').replace(/\/+$/, ''))
  for (const file of walk.files) {
    if (candidates.size >= SCAN_MAX_FILES + ONE_WAY_MAX) break
    if (prefixes.some(prefix => file === prefix || file.startsWith(`${prefix}/`))) candidates.add(file)
  }
  // v0.1.17 live gate (run 12): the files the mission names come first, then its scope directories,
  // then the rest, so the cap and the digest's budget never hide a door the plan will edit.
  const exact = new Set(scope.map(item => item.replace(/^\.\//, '').replace(/:\d+(?:-\d+)?$/, '')))
  for (const path of exact) if (walk.files.includes(path)) candidates.add(path)
  const rank = (path: string): number => (exact.has(path) ? 0 : prefixes.some(prefix => path.startsWith(`${prefix}/`)) ? 1 : 2)
  const oneWayDoors: OneWayDoor[] = []
  for (const path of [...candidates].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))) {
    if (oneWayDoors.length >= ONE_WAY_MAX) break
    let content = texts.get(path)
    if (content === undefined) {
      content = readCapped(join(repoRoot, path), READ_MAX_BYTES) ?? ''
      texts.set(path, content)
    }
    // v0.1.16 live Suite 2: money that is only price arithmetic (no charge, escrow or balance)
    // reads `money-math`, so a refactor of it is not escalated to a one-way door.
    const detail = oneWaySignalDetail(path, content)
    const signals = detail.signals.map(signal => (signal === 'money' && !detail.settlement ? 'money-math' : signal))
    if (signals.length > 0) oneWayDoors.push({ path, signals })
  }

  // v0.1.17: monoliths in scope, sized $0 (stat + one newline count), never read into a prompt.
  const monoliths: string[] = []
  for (const file of [...new Set(scope.map(item => item.replace(/^\.\//, '').replace(/:\d+(?:-\d+)?$/, '')))].sort()) {
    try {
      const abs = join(repoRoot, ...file.split('/'))
      const size = statSync(abs).size
      if (!statSync(abs).isFile() || estimateTokensOfBytes(size) <= MONOLITH_SLICE_TOKENS) continue
      const text = readFileSync(abs, 'utf8')
      monoliths.push(`${file} (${text.split('\n').length - (text.endsWith('\n') ? 1 : 0)} lines ~${estimateTokensOfBytes(size)} tokens)`)
    } catch {
      continue
    }
  }
  return {
    literals: missionLiteralsOf(repoRoot, mission),
    topology,
    oneWayDoors,
    narrowingTools: narrowingToolsOf(repoRoot, walk),
    agentLintRules: loadAgentLintRules(repoRoot).rules.length,
    ...(monoliths.length === 0 ? {} : { monoliths }),
  }
}

// ---------------------------------------------------------------------------------------------
// Digest

function listLine(label: string, items: string[], budget: number): string {
  let line = `${label}:`
  let used = 0
  for (const [index, item] of items.entries()) {
    const rest = items.length - index - 1
    const piece = `${used === 0 ? ' ' : ', '}${item}`
    const tail = rest > 0 ? ` (+${rest} more)` : ''
    if (line.length + piece.length + tail.length > budget) {
      return `${line} (+${items.length - index} more)`
    }
    line += piece
    used++
  }
  return used === 0 ? `${line} none` : line
}

/** v0.1.17: the scaffold line for monolith scope files (their Symbol & Slice Map is in the file index). */
export const MONOLITH_LABEL = '[MONOLITH_SLICE_REQUIRED] (edit_slices from the file index; never move code out; when two would fill over 85% of the context window, split by behavior and put new tests in a new test file; a sonnet contract over 280 words or 6 input->outcome rules is split by behavior)'

/** The scaffold line for files whose only signal is price arithmetic: not a door, and how it passes. */
export const MONEY_MATH_LABEL = 'money-math (playbook refactor two_way; one_way needs a test-runner verify_cmd)'

/** The compact `<PLAN_SCAFFOLD>` block orch-w1 reads on turn 1, at most `maxChars` characters. */
export function formatPlanScaffoldDigest(s: PlanScaffold, maxChars = 1500): string {
  const open = '<PLAN_SCAFFOLD>'
  const close = '</PLAN_SCAFFOLD>'
  const mathOnly = (door: OneWayDoor) => door.signals.length === 1 && door.signals[0] === 'money-math'
  const layer = (name: TopologyLayer) => s.topology.files.filter(file => file.layer === name).map(file => file.path)
  const tail = `narrowing: ${s.narrowingTools.length === 0 ? 'none' : s.narrowingTools.join(', ')}; agent-lint rules: ${s.agentLintRules}`
  const all: [string, string[]][] = [
    ['literals (verbatim)', s.literals.map(literal => JSON.stringify(literal))],
    // v0.1.17 live: "wave 1 core" drew depends_on edges from tasks that only import a core file (a seam refusal).
    ['core (an importer waits only to use what changes)', s.topology.waves.core],
    // Live Suite 2: price arithmetic listed as a door drew a one_way plan plan-check refused (a wasted turn).
    ['one-way doors', s.oneWayDoors.filter(door => !mathOnly(door)).map(door => `${door.path} [${door.signals.join('+')}]`)],
    [MONEY_MATH_LABEL, s.oneWayDoors.filter(mathOnly).map(door => door.path)],
    ['seams', layer('seam')],
    ['leaves', layer('leaf')],
    [MONOLITH_LABEL, s.monoliths ?? []],
  ]
  const sections = all.filter(([label, items]) => (label !== MONEY_MATH_LABEL && label !== MONOLITH_LABEL) || items.length > 0)
  // Every section keeps at least its `label: (+N more)` line, so a tight budget never hides a section.
  const minimal = sections.map(([label, items]) => (items.length === 0 ? `${label}: none` : `${label}: (+${items.length} more)`).length + 1)
  const lines: string[] = []
  let remaining = maxChars - open.length - close.length - tail.length - 3
  sections.forEach(([label, items], index) => {
    const reserve = minimal.slice(index + 1).reduce((sum, size) => sum + size, 0)
    const line = listLine(label, items, Math.min(remaining - reserve - 1, 600))
    lines.push(line)
    remaining -= line.length + 1
  })
  const out = [open, ...lines, tail, close].join('\n')
  if (out.length <= maxChars) return out
  return `${out.slice(0, Math.max(0, maxChars - close.length - 1))}\n${close}`.slice(-maxChars)
}
