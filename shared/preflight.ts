// Pure TypeScript: no Node built-ins, no npm imports. Runs in the Mod engine and in Node.
// v0.1.16 Pre-Proposal Readiness Gate ($0, mechanical): `/approve` starts unattended worktree
// execution at once, so a plan that defers a prerequisite ("if unavailable", "starting point"),
// guesses its scope, runs host delivery (gh pr create, git push, safe-merge) inside a worker, or
// depends on an unprobed external stack is refused before anything is staged. These are the text
// rules; supervisor/preflight.ts adds the disk rules (files, executables, package scripts, .env).

export type PreflightCode =
  | 'PREFLIGHT_UNRESOLVED_REQUIREMENTS'
  | 'PREFLIGHT_HEDGED_PLAN'
  | 'PREFLIGHT_SCOPE_INVALID'
  | 'PREFLIGHT_BATCH_TOO_LARGE'
  | 'PREFLIGHT_HOST_DELIVERY_IN_WORKER'
  | 'PREFLIGHT_VERIFY_INVALID'
  | 'PREFLIGHT_ENV_UNPROBED'

export type PreflightFailure = { code: PreflightCode; detail: string }

/** What the gate reads: the plan's own words, whichever form (flat or legacy packet) it came in. */
export type PreflightPlan = {
  goal: string
  files: readonly string[]
  checks: readonly string[]
  verify: readonly string[]
  guards: readonly string[]
  openQuestions: readonly string[]
  envVerified?: string
  allowLargeScope?: boolean
}

export const PREFLIGHT_MAX_FILES = 12
export const ENV_VERIFIED_MAX = 120

/** One line per code: what Main Chat does next. */
export const PREFLIGHT_GUIDANCE: Readonly<Record<PreflightCode, string>> = {
  PREFLIGHT_UNRESOLVED_REQUIREMENTS: 'Resolve every open question first: probe the repo and environment (Read/Grep/Glob, read-only Bash, scout_repo) or ask the user with AskUserQuestion, then call propose_mission.',
  PREFLIGHT_HEDGED_PLAN: '/approve runs unattended: a plan may not defer a prerequisite or guess its scope. Probe the repo/environment or ask the user via AskUserQuestion BEFORE calling propose_mission; do not stage a plan with caveats.',
  PREFLIGHT_SCOPE_INVALID: 'List every file the workers will edit or create, one repo-relative file path each (no directories, globs or "..."); inspect them first. A typo or a guessed path fails the PreToolUse scope lock after /approve.',
  PREFLIGHT_BATCH_TOO_LARGE: `Split the milestone into focused, file-complete batches (1-5 tickets, <= ${PREFLIGHT_MAX_FILES} files per mission) whose files you have inspected, and stage one batch at a time; pass allow_large_scope: true only when the user asked for one large batch.`,
  PREFLIGHT_HOST_DELIVERY_IN_WORKER: 'Workers verify code inside isolated .swarm/worktrees/* checkouts on swarm/<id>; run PR creation, scripts/safe-merge, pushes and live-DEV deployment checks in Main Chat after the swarm reaches DONE.',
  PREFLIGHT_VERIFY_INVALID: 'Each verify command must run in a fresh worktree as given: its executable on PATH or in node_modules/.bin, vendor/bin or .venv/bin, its npm/pnpm/yarn/composer script defined, its script file present. Read package.json / composer.json / scripts/ first.',
  PREFLIGHT_ENV_UNPROBED:
    'Verify command depends on external stack/network/E2E. Probe the actual script, stack, and target reachability in Main Chat first (or ask the user via AskUserQuestion), then pass a 1-line env_verified summary—or keep worker verify to worktree-runnable tests and run live-DEV E2E in Main Chat after DONE.',
}

type Rule = { pattern: RegExp; label: string }

/** Scope guessing: the plan admits it does not know its files or its steps yet. */
const SCOPE_GUESSES: readonly Rule[] = [
  { pattern: /\bstarting point\b/i, label: 'starting point' },
  { pattern: /\btouch(?:es|ing)? (?:more|other|additional) files\b/i, label: 'touch more files' },
  { pattern: /\badditional files as needed\b/i, label: 'additional files as needed' },
  { pattern: /\bTBD\b/, label: 'TBD' },
  { pattern: /(?:^|\s)TODO(?::|\s*$)/, label: 'TODO' },
]

/** Conditional skips and missing-environment fallbacks: a prerequisite deferred to the workers. */
const CONDITIONAL_SKIPS: readonly Rule[] = [
  { pattern: /\bif (?:it is |it's |they are |either is |either are |the \w+ (?:is|are) )?(?:unavailable|not available|unreachable|down)\b/i, label: 'if unavailable' },
  { pattern: /\bif blocked\b/i, label: 'if blocked' },
  { pattern: /\bif (?:the )?docker\b/i, label: 'if docker' },
  { pattern: /\bif (?:the )?vpn\b/i, label: 'if vpn' },
  { pattern: /\b(?:when|if) (?:it is |it's |they are )?(?:available|reachable)\b/i, label: 'when available' },
  { pattern: /\b(?:report|mark|flag|leave)(?:ed)?(?: (?:it|the \w+|this|them))? as unvalidated\b/i, label: 'report as unvalidated' },
  { pattern: /\bskip(?:ping)? (?:the )?(?:verification|verify|tests?|e2e) if\b/i, label: 'skip verification if' },
]

/** Host delivery a worker in an isolated worktree must never run. */
export const HOST_DELIVERY = /\b(gh\s+pr\s+(create|merge|close)|gh\s+issue\s+close|git\s+push|safe-merge)\b/i

/** A verify command that reaches outside the worktree: an E2E runner, a stack, the network. */
export const EXTERNAL_RUNTIME = /\b(?:playwright|cypress|docker(?:-compose)?|vpn)\b|(?:^|[\s/:._-])e2e(?:$|[\s/:._-])|\bcurl\s|https?:\/\/|--(?:target|env)[= ](?:dev|staging|prod)\b/i

/** Glob or ellipsis characters in a file spec. */
const GLOB = /[*?[\]]|\.\.\.|…/

const quote = (text: string): string => JSON.stringify(text.length > 60 ? `${text.slice(0, 57)}...` : text)

function hedges(field: string, items: readonly string[], rules: readonly Rule[]): string[] {
  const out: string[] = []
  items.forEach((item, index) => {
    for (const rule of rules) {
      if (rule.pattern.test(item)) {
        out.push(`${field}${items.length > 1 || field !== 'goal' ? `[${index}]` : ''} says "${rule.label}": ${quote(item)}`)
        break
      }
    }
  })
  return out
}

/** The text rules of the gate, in a fixed order; [] means the plan is ready as far as text goes. */
export function preflightText(plan: PreflightPlan): PreflightFailure[] {
  const failures: PreflightFailure[] = []
  const push = (code: PreflightCode, details: readonly string[]) => details.forEach(detail => failures.push({ code, detail }))

  const open = plan.openQuestions.map(item => item.trim()).filter(item => item !== '')
  push('PREFLIGHT_UNRESOLVED_REQUIREMENTS', open.map(item => `open question: ${quote(item)}`))

  const goal = [plan.goal]
  push('PREFLIGHT_HEDGED_PLAN', [
    ...hedges('goal', goal, [...SCOPE_GUESSES, ...CONDITIONAL_SKIPS]),
    ...hedges('checks', plan.checks, [...SCOPE_GUESSES, ...CONDITIONAL_SKIPS, { pattern: /\betc\.?(?:\s|$)/i, label: 'etc.' }]),
    ...hedges('verify', plan.verify, [...SCOPE_GUESSES, ...CONDITIONAL_SKIPS]),
    ...hedges('guards', plan.guards, [...SCOPE_GUESSES, ...CONDITIONAL_SKIPS]),
    ...hedges('files', plan.files, [{ pattern: /\betc\.?$/i, label: 'etc.' }]),
  ])

  const scope: string[] = []
  if (plan.files.length === 0) scope.push('files is empty: list every file the workers will edit or create')
  plan.files.forEach((file, index) => {
    if (GLOB.test(file)) scope.push(`files[${index}] ${quote(file)} is a glob or an ellipsis, not a file`)
    else if (file.endsWith('/') || file === '.' || file === '') scope.push(`files[${index}] ${quote(file)} is a directory, not a file`)
  })
  push('PREFLIGHT_SCOPE_INVALID', scope)

  if (plan.files.length > PREFLIGHT_MAX_FILES && plan.allowLargeScope !== true) {
    push('PREFLIGHT_BATCH_TOO_LARGE', [`${plan.files.length} files in one mission (cap ${PREFLIGHT_MAX_FILES} without allow_large_scope: true)`])
  }

  const delivery: string[] = []
  plan.verify.forEach((cmd, index) => {
    const hit = HOST_DELIVERY.exec(cmd)
    if (hit !== null) delivery.push(`verify[${index}] runs "${hit[1]}": ${quote(cmd)}`)
  })
  plan.checks.forEach((check, index) => {
    const hit = HOST_DELIVERY.exec(check)
    if (hit !== null) delivery.push(`checks[${index}] needs a worker to run "${hit[1]}": ${quote(check)}`)
  })
  push('PREFLIGHT_HOST_DELIVERY_IN_WORKER', delivery)

  const external = plan.verify.filter(cmd => EXTERNAL_RUNTIME.test(cmd))
  const env = (plan.envVerified ?? '').replace(/\s+/g, ' ').trim()
  if (env.length > ENV_VERIFIED_MAX) push('PREFLIGHT_ENV_UNPROBED', [`env_verified is ${env.length} chars; keep it to one line under ${ENV_VERIFIED_MAX + 1}`])
  else if (external.length > 0 && env === '') push('PREFLIGHT_ENV_UNPROBED', external.map(cmd => `verify ${quote(cmd)} needs an external stack/network/E2E target, and env_verified is missing`))
  return failures
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The gate's view of a tool input: the flat plan's fields, or a legacy `{ mission }` / bare
 * MissionPacket (scope, acceptance or must_be_true, proof_contract cmds, must_not_break, open_questions).
 * `env_verified` and `allow_large_scope` are read from the top level in either form.
 */
export function preflightPlanOf(input: unknown): PreflightPlan {
  const top = isRecord(input) ? input : {}
  const packet = isRecord(top.mission) ? top.mission : top
  const anchor = isRecord(packet.outcome_anchor) ? packet.outcome_anchor : {}
  const fromAnchor = (field: string, key: string) => (Array.isArray(anchor[field]) ? (anchor[field] as unknown[]).map(item => (isRecord(item) && typeof item[key] === 'string' ? (item[key] as string) : '')).filter(text => text !== '') : [])
  const flat = packet.files !== undefined || packet.checks !== undefined || packet.verify !== undefined
  const envVerified = typeof top.env_verified === 'string' ? top.env_verified : typeof packet.env_verified === 'string' ? packet.env_verified : undefined
  const allowLargeScope = top.allow_large_scope === true || packet.allow_large_scope === true
  return {
    goal: typeof packet.goal === 'string' ? packet.goal : '',
    files: flat ? strings(packet.files) : strings(packet.scope),
    checks: flat ? strings(packet.checks) : [...new Set([...strings(packet.acceptance), ...fromAnchor('must_be_true', 'assertion')])],
    verify: flat ? strings(packet.verify) : fromAnchor('proof_contract', 'cmd').filter(cmd => cmd.trim() !== ''),
    guards: flat ? strings(packet.guards) : fromAnchor('must_not_break', 'invariant'),
    openQuestions: strings(packet.open_questions),
    ...(envVerified === undefined ? {} : { envVerified }),
    ...(allowLargeScope ? { allowLargeScope: true } : {}),
  }
}

/** The codes in first-seen order. */
export function preflightCodes(failures: readonly PreflightFailure[]): PreflightCode[] {
  return [...new Set(failures.map(failure => failure.code))]
}

/**
 * A refusal Main Chat can act on: a headline naming the codes, one `CODE: detail` bullet per
 * problem, then one `Next:` bullet per code. Returned as headline + bullet lines (no `- ` prefix).
 */
export function formatPreflightRefusal(failures: readonly PreflightFailure[]): { headline: string; details: string[] } {
  const codes = preflightCodes(failures)
  return {
    headline: `propose_mission refused: ${codes.join(', ')} (nothing was staged).`,
    details: [...failures.map(failure => `${failure.code}: ${failure.detail}`), ...codes.map(code => `Next (${code}): ${PREFLIGHT_GUIDANCE[code]}`)],
  }
}

/** The one note a staged plan carries when the root .env will not exist in the worktrees. */
export const UNTRACKED_ENV_NOTE = 'Note: root .env is untracked; worktrees only contain tracked files + symlinked deps'
