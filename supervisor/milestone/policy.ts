// v0.2 E8.5 (#76) · the milestone policy (design §3.5, D1, D2): one approval with explicit policy
// instead of one approval per batch.
//
//   approval              auto | per-batch | per-epic: whether a planned batch waits for the
//                         person before its tasks start (per-epic: the first batch of each epic does,
//                         the later ones of an approved epic do not);
//   failure_scope         cone | milestone (schedule/cones.ts);
//   tolerated_failure_pct the quarantined share that ends the milestone (schedule/breaker.ts);
//   max_slots             the slot window's cap (schedule/slots.ts);
//   token_budget          tokens the milestone may spend (null: no budget). Once spent, the milestone
//                         holds NEEDS_USER and asks once; raising the budget releases it;
//   deadline              an ISO time (null: none). Once past, the milestone holds the same way.
//
// The policy is events in the milestone log, never a file: MILESTONE_POLICY records a patch (set at
// approval, changed later by `supervisor-cli milestone policy`), BATCH_APPROVED a person's approval of
// a batch or an epic, MILESTONE_HOLD a hold the reconciler put on (code) or took off (null). The
// reconciler folds them like every other event, so a restart rebuilds the same policy. A patch is
// checked before it is written; a recorded one that fails the check (a hand edit) is skipped whole.
//
// The defaults are the reconciler's behaviour before #76: auto approval, cone scope, 3 slots, no
// budget, no deadline. tolerated_failure_pct is carried and checked here; the reconciler does not
// enforce it yet (the breaker is not wired into the tick).

import type { CswarmEvent } from '../../shared/events'
import { DEFAULT_FAILURE_SCOPE } from '../schedule/cones'
import type { FailureScope } from '../schedule/cones'
import { DEFAULT_TOLERATED_FAILURE_PCT } from '../schedule/breaker'
import { DEFAULT_MAX_SLOTS } from '../schedule/slots'
import { readEventLog } from '../kernel/log'
import type { EventLog } from '../kernel/log'
import { CswarmError } from '../support'

export const POLICY_EVENT_KIND = 'MILESTONE_POLICY'
export const APPROVAL_EVENT_KIND = 'BATCH_APPROVED'
export const HOLD_EVENT_KIND = 'MILESTONE_HOLD'

export const APPROVAL_MODES = ['auto', 'per-batch', 'per-epic'] as const
export type ApprovalMode = (typeof APPROVAL_MODES)[number]

/** The most slots a policy may ask for. */
export const MAX_POLICY_SLOTS = 64

export type MilestonePolicy = {
  approval: ApprovalMode
  failure_scope: FailureScope
  tolerated_failure_pct: number
  max_slots: number
  /** Tokens the milestone may spend; null: no budget. */
  token_budget: number | null
  /** ISO time after which nothing new starts; null: none. */
  deadline: string | null
}

export type PolicyPatch = Partial<MilestonePolicy>

export const DEFAULT_POLICY: Readonly<MilestonePolicy> = Object.freeze({
  approval: 'auto',
  failure_scope: DEFAULT_FAILURE_SCOPE,
  tolerated_failure_pct: DEFAULT_TOLERATED_FAILURE_PCT,
  max_slots: DEFAULT_MAX_SLOTS,
  token_budget: null,
  deadline: null,
})

/** The codes a policy hold carries (PREREQUISITE in shared/errors.ts: the person changes the policy). */
export const HOLD_CODES = { tokens: 'MILESTONE_TOKEN_BUDGET_SPENT', deadline: 'MILESTONE_DEADLINE_PASSED' } as const
export type HoldCode = (typeof HOLD_CODES)[keyof typeof HOLD_CODES]
export type PolicyHold = { code: HoldCode; message: string }

/** The failure code a batch waiting for approval is asked under. */
export const AWAITING_APPROVAL_CODE = 'BATCH_AWAITING_APPROVAL'

const FIELDS: readonly (keyof MilestonePolicy)[] = ['approval', 'failure_scope', 'tolerated_failure_pct', 'max_slots', 'token_budget', 'deadline']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A policy patch, checked: known fields only, each valid, at least one. Throws INVALID_POLICY. */
export function checkPolicyPatch(value: unknown): PolicyPatch {
  const fail = (why: string): never => {
    throw new CswarmError('INVALID_POLICY', `milestone policy: ${why}`)
  }
  if (!isRecord(value)) return fail('expected an object')
  const unknown = Object.keys(value).filter(field => !(FIELDS as readonly string[]).includes(field))
  if (unknown.length > 0) return fail(`unknown field(s) ${unknown.join(', ')}`)
  if (Object.keys(value).length === 0) return fail('the patch changes nothing')
  const patch: PolicyPatch = {}
  if ('approval' in value) {
    if (!(APPROVAL_MODES as readonly unknown[]).includes(value.approval)) return fail(`approval must be one of ${APPROVAL_MODES.join(', ')}`)
    patch.approval = value.approval as ApprovalMode
  }
  if ('failure_scope' in value) {
    if (value.failure_scope !== 'cone' && value.failure_scope !== 'milestone') return fail('failure_scope must be cone or milestone')
    patch.failure_scope = value.failure_scope
  }
  if ('tolerated_failure_pct' in value) {
    const pct = value.tolerated_failure_pct
    if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) return fail('tolerated_failure_pct must be a number from 0 to 100')
    patch.tolerated_failure_pct = pct
  }
  if ('max_slots' in value) {
    const slots = value.max_slots
    if (!Number.isSafeInteger(slots) || (slots as number) < 1 || (slots as number) > MAX_POLICY_SLOTS) return fail(`max_slots must be an integer from 1 to ${MAX_POLICY_SLOTS}`)
    patch.max_slots = slots as number
  }
  if ('token_budget' in value) {
    const budget = value.token_budget
    if (budget !== null && (!Number.isSafeInteger(budget) || (budget as number) < 1)) return fail('token_budget must be a positive integer or null')
    patch.token_budget = budget as number | null
  }
  if ('deadline' in value) {
    const deadline = value.deadline
    if (deadline !== null && (typeof deadline !== 'string' || !Number.isFinite(Date.parse(deadline)))) return fail('deadline must be an ISO time or null')
    patch.deadline = deadline === null ? null : new Date(Date.parse(deadline as string)).toISOString()
  }
  return patch
}

/** The policy after one event: a MILESTONE_POLICY patch is applied; anything else (or an invalid patch) leaves it. */
export function applyPolicyEvent(policy: MilestonePolicy, event: CswarmEvent): MilestonePolicy {
  if (event.kind !== POLICY_EVENT_KIND || !isRecord(event.data)) return policy
  try {
    return { ...policy, ...checkPolicyPatch(event.data.patch) }
  } catch {
    return policy
  }
}

/** The policy the events record, over the defaults. */
export function policyOf(events: Iterable<CswarmEvent>): MilestonePolicy {
  let policy: MilestonePolicy = { ...DEFAULT_POLICY }
  for (const event of events) policy = applyPolicyEvent(policy, event)
  return policy
}

/** An approval subject: `batch:<id>` or `epic:<n>`. */
const SUBJECT = /^(batch:[A-Za-z0-9][A-Za-z0-9._-]{0,127}|epic:[1-9]\d{0,8})$/

/** The subject an approval of a batch's plan names under `policy`; undefined when it needs none (auto). */
export function approvalSubject(policy: MilestonePolicy, batch: string, epics: readonly (number | null)[]): string | undefined {
  if (policy.approval === 'auto') return undefined
  const epic = epics.find((value): value is number => value !== null)
  // A batch never mixes epics (milestone/batcher.ts); one with none is approved alone.
  return policy.approval === 'per-epic' && epic !== undefined ? `epic:${epic}` : `batch:${batch}`
}

/** The subjects the events approve. */
export function approvalsOf(events: Iterable<CswarmEvent>): Set<string> {
  const out = new Set<string>()
  for (const event of events) if (event.kind === APPROVAL_EVENT_KIND && isRecord(event.data) && typeof event.data.subject === 'string' && SUBJECT.test(event.data.subject)) out.add(event.data.subject)
  return out
}

/** The hold `policy` puts on a milestone that has spent `tokens` at `now` (epoch ms), if any: the budget first. */
export function policyHold(policy: MilestonePolicy, tokens: number, now: number): PolicyHold | undefined {
  if (policy.token_budget !== null && tokens >= policy.token_budget) {
    return { code: HOLD_CODES.tokens, message: `${tokens} of ${policy.token_budget} budgeted tokens spent; raise token_budget (milestone policy --token-budget) to go on` }
  }
  if (policy.deadline !== null && now >= Date.parse(policy.deadline)) {
    return { code: HOLD_CODES.deadline, message: `the deadline ${policy.deadline} has passed; move it (milestone policy --deadline) to go on` }
  }
  return undefined
}

const countOf = (dir: string, kind: string): number => {
  let n = 0
  for (const event of readEventLog(dir)) if (event.kind === kind) n += 1
  return n
}

/** Records a policy change (checked first: nothing invalid is written) and returns the policy it gives. */
export function setPolicy(log: EventLog, patch: unknown, reason?: string): MilestonePolicy {
  const checked = checkPolicyPatch(patch)
  log.append({ kind: POLICY_EVENT_KIND, key: `milestone-policy:${countOf(log.dir, POLICY_EVENT_KIND) + 1}`, data: { patch: checked, ...(reason === undefined ? {} : { reason }) } })
  return policyOf(readEventLog(log.dir))
}

/** Records a person's approval of a batch (`batch:<id>`) or an epic (`epic:<n>`). Throws INVALID_POLICY for any other subject. */
export function approve(log: EventLog, subject: string): void {
  if (!SUBJECT.test(subject)) throw new CswarmError('INVALID_POLICY', `approval subject ${JSON.stringify(subject)} is not batch:<id> or epic:<n>`)
  log.append({ kind: APPROVAL_EVENT_KIND, key: `milestone-approval:${subject}`, data: { subject } })
}

/** Records a hold the reconciler puts on (`hold`) or takes off (undefined). */
export function recordHold(log: EventLog, seq: number, hold: PolicyHold | undefined): void {
  log.append({ kind: HOLD_EVENT_KIND, key: `milestone-hold:${seq}`, data: hold === undefined ? { code: null } : { code: hold.code, message: hold.message } })
}
