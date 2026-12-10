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

export type TaskAuditCode = 'TASK_PACKET_OUT_OF_SANDBOX' | 'TASK_PACKET_UNEXPANDED_TICKET_REF'
export type TaskAuditIssue = { code: TaskAuditCode; message: string }

/**
 * The self-containment audit of one TaskPacket (v0.1.16 hermetic bridge). A worker can only run
 * what its worktree holds and only knows what its packet says, so a packet is refused when its
 * contract or verify_cmd sends the worker outside the sandbox (gh, ssh, safe-merge, dev-session,
 * git push, remote URLs in verify), or when its contract cites `#NNNN` tickets without at least
 * TICKET_SPEC_MIN_CHARS of concrete behavior beyond the references.
 */
export function auditTaskPacket(task: { task_id: string; contract: string; verify_cmd: string }): TaskAuditIssue[] {
  const issues: TaskAuditIssue[] = []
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
export const ORCHESTRATOR_MAX_TURNS = 6
export const ORCHESTRATOR_FREEZE_TURN = 5
