/**
 * Drift rules: transitions that only exist between two readings.
 *
 * They read exactly the counters `PreviousSnapshot` carries, and return `na`
 * (by not applying) when a counter was unreadable on either side — "no commit
 * table" must never read as "no new commits".
 */

import type { Rule, RuleResult } from "../audit.ts"

/** DR1 - a deliverable became approved with no new round and no new commit. */
export const DR1: Rule = {
  id: "DR1",
  title: "Approval came with new evidence",
  severity: "C",
  applies: ({ current, previous }) =>
    previous !== undefined &&
    previous.counters.rounds !== null &&
    previous.counters.commits !== null &&
    current.commits !== null,
  evaluate({ current, previous }): RuleResult {
    const before = previous!.counters
    const found = current.tasks.filter(
      (task) => task.status === "approved" && !before.approvedIds.includes(task.id),
    )
    if (found.length === 0) return {}

    const roundsGrew = current.roundsRecorded > (before.rounds ?? 0)
    const commitsGrew = (current.commits ?? 0) > (before.commits ?? 0)
    if (roundsGrew || commitsGrew) return {}

    return {
      findings: found.map((task) => ({
        deliverable: task.id,
        code: "approval-without-evidence",
        detail: `${task.id} became approved with no new review round and no new commit`,
      })),
    }
  },
}

/** DR2 - recorded spend went down, which a ledger rewrite can hide. */
export const DR2: Rule = {
  id: "DR2",
  title: "Budget usage only moves forward",
  severity: "M",
  applies: ({ previous }) => previous !== undefined && Object.keys(previous.counters.budgetUsed).length > 0,
  evaluate({ current, previous }): RuleResult {
    const before = previous!.counters.budgetUsed
    const now = new Map<string, number>()
    for (const line of current.budget) {
      if (line.usedValue !== undefined) now.set(line.unit, line.usedValue)
    }

    // The ledger had budget rows before and has none now: that is the rewritten
    // ledger this rule exists for, and it must not read as "nothing changed".
    if (now.size === 0) return { unknowns: [{ reason: "section-missing" }] }

    const findings = Object.entries(before)
      .filter(([unit, used]) => now.has(unit) && (now.get(unit) as number) < used)
      .map(([unit, used]) => ({
        code: "budget-decreased",
        detail: `${unit}: used fell from ${used} to ${now.get(unit)}`,
      }))

    return { findings }
  },
}

/** DR3 - scope changed without an escalation explaining why. */
export const DR3: Rule = {
  id: "DR3",
  title: "Deliverable count changes only through an escalation",
  severity: "M",
  applies: ({ current, previous }) =>
    previous !== undefined &&
    previous.counters.escalations !== null &&
    previous.counters.deliverables !== null &&
    current.escalationCount !== null,
  evaluate({ current, previous }): RuleResult {
    const before = previous!.counters
    if (current.sections.backlog === false) return { unknowns: [{ reason: "section-missing" }] }
    if (current.deliverables === before.deliverables) return {}
    // `applies` guarantees the current counter is readable; no `?? 0` coercion.
    if ((current.escalationCount as number) > 0) return {}

    return {
      findings: [
        {
          code: "scope-changed-silently",
          detail: `deliverable count moved from ${before.deliverables} to ${current.deliverables} with no escalation`,
        },
      ],
    }
  },
}

export const DRIFT_RULES: readonly Rule[] = [DR1, DR2, DR3]
