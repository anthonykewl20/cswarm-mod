// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
// v0.1.16 hermetic bridge: what a swarm worker can and cannot do, as data. A worker runs in an
// isolated git worktree with scoped read/edit/search/diff tools and the mechanical `verify` gate;
// it has no gh, no shell beyond verify, no SSH, no VPN, no live DEV and no GitHub ticket bodies.
// The same rules serve three gates: propose_mission's preflight ($0, before /approve), plan-waves
// (the orchestrator's packets) and the SpawnGate (the last check before a worker starts).

/** One sandbox escape: a command or a host a worker in an isolated worktree cannot reach. */
export type SandboxRule = { pattern: RegExp; label: string }

/**
 * Operations only Main Chat (the person's host session) can run: GitHub writes and reads through
 * gh, pushes and merges, SSH/SCP, VPN, live-DEV targets and the repo's host delivery scripts, and
 * interactive daemons that never exit.
 */
export const OUT_OF_SANDBOX_RULES: readonly SandboxRule[] = [
  { pattern: /(?:^|[\s;&|(`])gh\s+(?:pr|issue|api|run|repo|release|workflow|auth|search|project)\b/i, label: 'gh' },
  { pattern: /\bgit\s+push\b/i, label: 'git push' },
  { pattern: /\bsafe-merge\b/i, label: 'safe-merge' },
  { pattern: /\bdev-session(?:\.sh)?\b/i, label: 'dev-session' },
  { pattern: /(?:^|[\s;&|(`])ssh\s/i, label: 'ssh' },
  { pattern: /(?:^|[\s;&|(`])scp\s/i, label: 'scp' },
  { pattern: /\bvpn\b/i, label: 'vpn' },
  { pattern: /--(?:target|env)[= ](?:dev|staging|prod)\b/i, label: '--target=dev' },
  { pattern: /\bmb-dev\b/i, label: 'mb-dev' },
  { pattern: /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:dev|serve|start:dev|watch)\b/i, label: 'npm run dev' },
  { pattern: /\bartisan\s+serve\b/i, label: 'artisan serve' },
]

/** A remote URL in a verify command: the worktree has no network contract. */
const REMOTE_URL = /\bhttps?:\/\/(?!(?:localhost|127\.0\.0\.1)\b)/i

/** The first sandbox escape in a text, or undefined. `urls` also refuses remote http(s) URLs. */
export function outOfSandbox(text: string, options: { urls?: boolean } = {}): string | undefined {
  for (const rule of OUT_OF_SANDBOX_RULES) if (rule.pattern.test(text)) return rule.label
  if (options.urls === true && REMOTE_URL.test(text)) return 'remote URL'
  return undefined
}

/** `#3923`, `GH-3923`, `owner/repo#3923` and `https://github.com/o/r/issues/3923` (also /pull/). */
const TICKET_PATTERNS: readonly RegExp[] = [
  /https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/(\d{1,7})\b/gi,
  /\bGH-(\d{1,7})\b/g,
  /(?:^|[^\w&/#])#(\d{2,7})\b/g,
]

/** Every GitHub issue number a text cites, ascending and without repeats. */
export function ticketRefs(...texts: readonly string[]): number[] {
  const found = new Set<number>()
  for (const text of texts) {
    for (const pattern of TICKET_PATTERNS) {
      pattern.lastIndex = 0
      for (let hit = pattern.exec(text); hit !== null; hit = pattern.exec(text)) found.add(Number(hit[1]))
    }
  }
  return [...found].filter(n => Number.isSafeInteger(n) && n > 0).sort((a, b) => a - b)
}

/** The text with every ticket reference and its glue removed: what the task says beyond "fix #N". */
export function textBeyondTicketRefs(text: string): string {
  let rest = text
  for (const pattern of TICKET_PATTERNS) rest = rest.replace(new RegExp(pattern.source, pattern.flags), ' ')
  return rest
    .replace(/\b(?:GH|issues?|tickets?|fix(?:es)?|resolve[sd]?|closes?|see|and|per|from|for|in|the)\b/gi, ' ')
    .replace(/[\s,;:.()[\]-]+/g, ' ')
    .trim()
}

/** How much behavior a packet that cites tickets must spell out beyond the references themselves. */
export const TICKET_SPEC_MIN_CHARS = 80

export type TaskAuditCode = 'TASK_PACKET_OUT_OF_SANDBOX' | 'TASK_PACKET_UNEXPANDED_TICKET_REF' | 'TASK_VERIFY_TSC_FILE_WITH_TSCONFIG' | 'TASK_VERIFY_NPX_NETWORK_INSTALL'

/**
 * What the repo holds, as data (this module reads no files): the directories ('' is the root) that
 * hold a tsconfig.json, and the executables in each directory's `node_modules/.bin`.
 */
export type VerifyCmdEnv = { tsconfigDirs: readonly string[]; localBins: Readonly<Record<string, readonly string[]>> }

/** Shell words of one simple command, quotes removed (no expansion). */
function shellWords(segment: string): string[] {
  const words: string[] = []
  const re = /'([^']*)'|"((?:\\.|[^"\\])*)"|(\S+)/g
  for (let hit = re.exec(segment); hit !== null; hit = re.exec(segment)) words.push(hit[1] ?? hit[2] ?? hit[3] ?? '')
  return words
}

/** `a/./b/../c` relative to the repo root, or undefined when it leaves the root. */
function joinRel(base: string, dir: string): string | undefined {
  const parts = dir.startsWith('/') ? [] : base.split('/').filter(Boolean)
  for (const part of dir.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) return undefined
      parts.pop()
    } else parts.push(part)
  }
  return parts.join('/')
}

const TS_FILE_ARG = /\.(?:ts|tsx|mts|cts)$/

/**
 * Static CLI pitfalls in a verify_cmd (v0.1.16 polyglot audit), against the repo as `env` says:
 * `tsc --noEmit src/a.ts` where a tsconfig.json applies (TS5112 / TS5042: tsc refuses or ignores
 * file arguments next to a project), and `npx <pkg>` for a package no local node_modules/.bin
 * holds (an npx network install: slow, unpinned, and offline workers fail). `cd <dir> &&` moves
 * the directory the later commands are checked in.
 */
export function verifyCmdPitfalls(taskId: string, verifyCmd: string, env: VerifyCmdEnv): TaskAuditIssue[] {
  const issues: TaskAuditIssue[] = []
  let cwd = ''
  for (const raw of verifyCmd.split(/&&|\|\||;|\||\n/)) {
    const words = shellWords(raw.replace(/[()]/g, ' ')).filter(word => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word))
    if (words.length === 0) continue
    if (words[0] === 'cd') {
      const next = words[1] === undefined ? undefined : joinRel(cwd, words[1])
      if (next !== undefined) cwd = next
      continue
    }
    let rest = words
    let viaNpx = false
    if (rest[0] === 'npx') {
      viaNpx = true
      const offline = rest.includes('--no-install') || rest.includes('--no') || rest.includes('--offline')
      const args = rest.slice(1)
      let pkg: string | undefined
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i] as string
        if (arg === '-p' || arg === '--package' || arg === '-c' || arg === '--call') {
          i += 1
          continue
        }
        if (arg.startsWith('-')) continue
        pkg = arg
        rest = args.slice(i)
        break
      }
      if (pkg === undefined) continue
      const bin = pkg.replace(/^(@[^/]+\/)?([^@]+)(?:@.*)?$/, (_m, _scope: string | undefined, name: string) => name)
      const bins = new Set([...(env.localBins[cwd] ?? []), ...(env.localBins[''] ?? [])])
      if (!offline && !bins.has(bin)) {
        issues.push({ code: 'TASK_VERIFY_NPX_NETWORK_INSTALL', message: `task ${taskId}: verify_cmd runs \`npx ${pkg}\`, which no local node_modules/.bin${cwd === '' ? '' : ` (root or ${cwd})`} holds: npx would download it, and an offline worker fails. Use a script from package.json, a locally installed bin, or \`npx --no-install\`` })
      }
    }
    const exe = rest[0] ?? ''
    if (exe === 'tsc' || exe.endsWith('/tsc') || (viaNpx && exe === 'typescript')) {
      const args = rest.slice(1)
      const files = args.filter((arg, i) => !arg.startsWith('-') && TS_FILE_ARG.test(arg) && !/^(?:-p|--project)$/.test(args[i - 1] ?? ''))
      if (files.length > 0 && env.tsconfigDirs.includes(cwd)) {
        issues.push({ code: 'TASK_VERIFY_TSC_FILE_WITH_TSCONFIG', message: `task ${taskId}: verify_cmd passes ${files.join(', ')} to tsc where ${cwd === '' ? '' : `${cwd}/`}tsconfig.json applies; tsc rejects or ignores file args next to a project (TS5112 / TS5042). Use \`tsc --noEmit\` or \`tsc --noEmit -p <tsconfig>\` (better: the mission's own typecheck command)` })
      }
    }
  }
  return issues
}

/** How a verify_cmd's dry run on the clean base ended (classifyBaselineProbe). */
export type BaselineProbeVerdict = 'ok' | 'failing' | 'broken' | 'inconclusive'

/** Output that proves the command itself (not the code under test) is broken. */
const BROKEN_COMMAND_PATTERNS: readonly RegExp[] = [
  /\berror TS(?:5023|5042|5112|6053)\b/,
  /\b(?:unknown|invalid|unrecognized|unrecognised) (?:cli )?option\b/i,
  /\bcommand not found\b/i,
  /^(?:[\w./-]*sh|sh): (?:\d+: )?[^\n]*: not found$/m,
  /Cannot find module '[^'\n]+'[\s\S]{0,4000}?requireStack: \[\s*\]/,
  /can't open file [^\n]*No such file or directory/i,
  /^(?:[\w./-]*sh|sh)(?:: line \d+)?: [^\n]*: No such file or directory$/m,
  /Could not open input file/,
  /PHP Fatal error:[^\n]*(?:vendor\/autoload\.php|bootstrap)/i,
  /Failed opening required '[^'\n]*vendor\/autoload\.php'/,
  /Cannot open bootstrap script/i,
  /You need to set up the project dependencies using Composer/i,
]

/**
 * The verdict of one baseline dry run: exit 0 is ok; a timeout proves nothing (inconclusive);
 * exit 126/127, tsc's project errors (TS5023/5042/5112/6053), an unknown or invalid option, a
 * missing command, a missing runner entry module or script, and a Composer / PHPUnit bootstrap
 * fatal are broken; any other non-zero exit is an honest failing test (bugfix repos start red).
 * Returns the verdict and, for broken, the output line that proves it.
 */
export function classifyBaselineProbe(run: { exitCode: number; timedOut: boolean; output: string }): { verdict: BaselineProbeVerdict; evidence?: string } {
  if (run.timedOut) return { verdict: 'inconclusive' }
  if (run.exitCode === 0) return { verdict: 'ok' }
  for (const pattern of BROKEN_COMMAND_PATTERNS) {
    const hit = pattern.exec(run.output)
    if (hit !== null) {
      const at = run.output.lastIndexOf('\n', hit.index) + 1
      const end = run.output.indexOf('\n', hit.index)
      return { verdict: 'broken', evidence: run.output.slice(at, end === -1 ? undefined : end).trim().slice(0, 300) }
    }
  }
  if (run.exitCode === 126 || run.exitCode === 127) return { verdict: 'broken', evidence: (run.output.trim().split('\n').pop() ?? `exit ${run.exitCode}`).slice(0, 300) || `exit ${run.exitCode}` }
  return { verdict: 'failing' }
}
export type TaskAuditIssue = { code: TaskAuditCode; message: string }

/**
 * The self-containment audit of one TaskPacket (v0.1.16 hermetic bridge). A worker can only run
 * what its worktree holds and only knows what its packet says, so a packet is refused when its
 * contract or verify_cmd sends the worker outside the sandbox (gh, ssh, safe-merge, dev-session,
 * git push, remote URLs in verify), or when its contract cites `#NNNN` tickets without at least
 * TICKET_SPEC_MIN_CHARS of concrete behavior beyond the references. With `env`, the verify_cmd
 * also gets the static CLI pitfall lints (verifyCmdPitfalls).
 */
export function auditTaskPacket(task: { task_id: string; contract: string; verify_cmd: string }, env?: VerifyCmdEnv): TaskAuditIssue[] {
  const issues: TaskAuditIssue[] = []
  if (env !== undefined) issues.push(...verifyCmdPitfalls(task.task_id, task.verify_cmd, env))
  const inContract = outOfSandbox(task.contract)
  if (inContract !== undefined) {
    issues.push({ code: 'TASK_PACKET_OUT_OF_SANDBOX', message: `task ${task.task_id}: the contract asks the worker to use ${inContract}, which an isolated worktree does not have; do that in Main Chat before or after the swarm` })
  }
  const inVerify = outOfSandbox(task.verify_cmd, { urls: true })
  if (inVerify !== undefined) {
    issues.push({ code: 'TASK_PACKET_OUT_OF_SANDBOX', message: `task ${task.task_id}: verify_cmd uses ${inVerify}; verify must run inside the worktree (tests, build, typecheck)` })
  }
  const refs = ticketRefs(task.contract)
  if (refs.length > 0) {
    const beyond = textBeyondTicketRefs(task.contract)
    if (beyond.length < TICKET_SPEC_MIN_CHARS) {
      issues.push({
        code: 'TASK_PACKET_UNEXPANDED_TICKET_REF',
        message: `task ${task.task_id}: the contract cites ${refs.map(n => `#${n}`).join(', ')} but spells out only ${beyond.length} chars of behavior (need ${TICKET_SPEC_MIN_CHARS}+); workers cannot read GitHub: inline the files, symbols and expected behavior from the ticket`,
      })
    }
  }
  return issues
}

/**
 * Main Chat's half of the division of labor, injected once per conversation (prompt.context).
 * Kept short: it rides on every Main Chat turn.
 */
export const WORKER_CAPABILITIES = [
  'Swarm workers DO have: an isolated git worktree of this repo, scoped file read/edit/search/diff, and the mechanical verify gate (your verify commands run there: tests, build, typecheck), plus mutation/BFS checks and an Opus review.',
  'Workers do NOT have: gh or GitHub ticket bodies, SSH, VPN, live DEV, Docker you did not probe, or host scripts (scripts/safe-merge, dev-session). Main Chat owns those: before a swarm, fetch tickets with gh_read and put the behavior in checks or a spec_file; after DONE, run gh pr create / safe-merge / live-DEV checks here.',
  'Split milestones into 1-4 ticket, self-contained code batches. On a BLOCKED or NEEDS_USER wake-up, resolve the named prerequisite here, run /swarm-reset, and stage a clean batch; workers do run tests, so never tell the user they cannot.',
].join('\n')

/**
 * One line of at most `max` characters, cut at a sentence or word boundary with `…` (never
 * mid-word): `The contract al` can no longer happen. Control characters become spaces.
 */
export function clipAtWord(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const room = flat.slice(0, Math.max(1, max - 1))
  const sentence = Math.max(room.lastIndexOf('. '), room.lastIndexOf('; '), room.lastIndexOf('! '), room.lastIndexOf('? '))
  if (sentence >= max * 0.6) return `${room.slice(0, sentence + 1)} …`.slice(0, max)
  const space = room.lastIndexOf(' ')
  const cut = space >= max * 0.4 ? room.slice(0, space) : room
  return `${cut.replace(/[\s,;:(-]+$/, '')}…`
}

/** The orchestrator's report_plan_blocker codes (v0.1.16): planning stops with no worker started. */
export const PLAN_BLOCKER_CODES = ['MISSING_TICKET_SPEC', 'NEEDS_HOST_OR_LIVE_ENV', 'SCOPE_TOO_BROAD', 'AMBIGUOUS_REQUIREMENT'] as const
export type PlanBlockerCode = (typeof PLAN_BLOCKER_CODES)[number]
export type PlanBlocker = { code: PlanBlockerCode; reason: string; missing_items: string[] }

/** The orchestrator's turn budget, and the turn from which only planning tools answer. */
/**
 * v0.1.17 live runs 16-22 (user choice "8 turns, freeze at 7"): the planner used 6/6 turns in 6 of 7
 * runs and wrote no plan in 2; it measures from about turn 4, and each size or behaviour refusal
 * costs a turn. Two more rounds to measure, fix and plan; survey tools still close two turns early.
 */
export const ORCHESTRATOR_MAX_TURNS = 8
export const ORCHESTRATOR_FREEZE_TURN = 7
