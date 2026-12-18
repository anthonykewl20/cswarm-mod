// v0.2 E7.6 (#66) · batch plan coverage per ticket and acceptance item (design §3.6, audit F20).
//
// Plan coverage used to be checked per OC-*/PR-* id only, and a batch plan whose tasks named no ticket
// counted every task for every ticket, so a plan could leave a ticket or an acceptance item with no
// work and still be accepted. A batch plan is refused unless:
//   - every ticket of the batch has a task that names it (`ticket`); only in a one-ticket batch does a
//     task that names no ticket count for that ticket, since there is no other ticket it could be for;
//   - every acceptance item of every ticket (1-based, in the ledger's order) is listed in the
//     `acceptance` of a task that covers that ticket: that task's check proves the item.
// Pure: no I/O. The reconciler's checkPlan refuses with the first issue's code (TASK_FAULT, retried with the reasons).

/** The ledger fields coverage reads from a batch ticket. */
export type CoverageTicket = { number: number; acceptance: readonly string[] }

/** The plan fields coverage reads from a task. */
export type CoverageTask = { task_id: string; ticket?: number; acceptance?: readonly number[] }

export type CoverageIssue =
  | { code: 'UNCOVERED_TICKET'; ticket: number; message: string }
  | { code: 'UNCOVERED_ACCEPTANCE'; ticket: number; items: number[]; message: string }

/** Every ticket with no task, then every acceptance item with no check, in ticket order; `[]` when the plan covers the batch. */
export function batchCoverageIssues(tickets: readonly CoverageTicket[], tasks: readonly CoverageTask[]): CoverageIssue[] {
  const sorted = [...tickets].sort((a, b) => a.number - b.number)
  const only = sorted.length === 1 ? sorted[0]?.number : undefined
  const tasksOf = (number: number): CoverageTask[] => tasks.filter(task => task.ticket === number || (task.ticket === undefined && number === only))
  const issues: CoverageIssue[] = []
  for (const ticket of sorted) {
    if (tasksOf(ticket.number).length === 0) {
      issues.push({ code: 'UNCOVERED_TICKET', ticket: ticket.number, message: `ticket #${ticket.number} has no task (name it in a task's ticket)` })
    }
  }
  for (const ticket of sorted) {
    const checked = new Set(tasksOf(ticket.number).flatMap(task => task.acceptance ?? []))
    const items = ticket.acceptance.map((_, index) => index + 1).filter(item => !checked.has(item))
    if (items.length > 0) {
      issues.push({ code: 'UNCOVERED_ACCEPTANCE', ticket: ticket.number, items, message: `ticket #${ticket.number} acceptance item(s) ${items.join(', ')} have no check (list them in the acceptance of a task for #${ticket.number})` })
    }
  }
  return issues
}
