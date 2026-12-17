// v0.2 E10.5 (#28) · the workflow-audit gate (design §3.8) on the gate interface. The $0 static audit
// of the .github/ workflow and action files, dependabot config and CODEOWNERS among a task's edit
// targets, as touched files (strict rules). A blocking finding is WORKFLOW_AUDIT_FAILED, as in the
// engine; it runs with verification on or off. The worktree is only read.

import { auditDevopsFiles, devopsAuditKind } from '../workflow-audit'
import type { AuditReport } from '../workflow-audit'
import { fail, gateLine, pass } from './gate'
import type { Gate, GateTask } from './gate'

export const WORKFLOW_AUDIT_GATE_ID = 'workflow-audit'

export type WorkflowAuditFacts = {
  /** The worker's worktree: read, never written. */
  worktree: string
  editTargets: readonly string[]
  /** Told the report (the engine counts its findings for the static_audit task check) before the verdict. */
  onAudit?: (report: AuditReport) => void
}

const audited = (facts: WorkflowAuditFacts): string[] => facts.editTargets.filter(path => devopsAuditKind(path) !== undefined)

export function workflowAuditGate<T extends GateTask = GateTask>(): Gate<T, WorkflowAuditFacts> {
  return {
    id: WORKFLOW_AUDIT_GATE_ID,
    applies: (_task, facts) => audited(facts).length > 0,
    run({ facts }) {
      const audit = auditDevopsFiles(facts.worktree, audited(facts), { touched: true })
      facts.onAudit?.(audit)
      if (audit.blocking === 0) return pass()
      const blocking = audit.findings.filter(item => item.severity === 'blocking')
      const first = blocking.slice(0, 3).map(item => `${item.rule} ${item.file}:${item.line}`).join(', ')
      return fail('WORKFLOW_AUDIT_FAILED', `${audit.blocking} blocking finding(s): ${gateLine(first, 300)}`, [...new Set(blocking.map(item => item.file))])
    },
  }
}
