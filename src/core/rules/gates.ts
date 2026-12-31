/**
 * Gate rules (G1-G14).
 *
 * Each rule answers one question the protocol asks in prose. Rules are pure and
 * synchronous; they read the parsed snapshot and, when needed, resolved probes.
 *
 * Two habits keep them honest:
 * - absence of evidence is `unknown`, never `pass`;
 * - a ledger row that cannot be linked to a deliverable downgrades "missing" to
 *   `unknown-deliverable`, because the evidence may exist under a heading the
 *   parser could not resolve.
 */

import type { PlanRound, PlanSnapshot, PlanTask } from "../state.ts"
import { extractSha } from "../state.ts"
import type { FindingDraft, Rule, RuleResult, UnknownReason } from "../audit.ts"

/** A gate/approve cell counts as passing with either word; plans use both. */
const PASS = /\b(pass|green)\b/i

/** "early close" is a compliant closure path that needs no separate approve run. */
const EARLY_CLOSE = /\bearly[- ]close\b|fecho antecipado/i

/** Rows attributed to one deliverable. */
function rowsFor(plan: PlanSnapshot, task: PlanTask): readonly PlanRound[] {
  return plan.rounds.filter((row) => row.deliverableId === task.id)
}

/** True when the ledger carries rows whose deliverable could not be resolved. */
function hasUnresolvedRows(plan: PlanSnapshot): boolean {
  return plan.rounds.some((row) => row.deliverableId === undefined)
}

const approvedTasks = (plan: PlanSnapshot): readonly PlanTask[] =>
  plan.tasks.filter((task) => task.status === "approved")

/**
 * Builds a rule that requires explanatory rows of given kinds for every
 * approved deliverable. G1 and G2 differ only in which kinds count and whether
 * an early close excuses the missing approve run.
 */
function evidenceRule(spec: {
  id: string
  title: string
  kinds: readonly PlanRound["kind"][]
  code: string
  label: string
  allowEarlyClose?: boolean
}): Rule {
  return {
    id: spec.id,
    title: spec.title,
    severity: "C",
    // Nothing approved means nothing to check: `na`, not a silent pass.
    applies: ({ current }) => approvedTasks(current).length > 0,
    evaluate({ current }): RuleResult {
      const approved = approvedTasks(current)
      if (approved.length === 0) return {}
      if (!current.sections.ledger) return { unknowns: [{ reason: "section-missing" }] }

      const findings: FindingDraft[] = []
      const unknowns: { deliverable?: string; reason: UnknownReason }[] = []
      const unresolved = hasUnresolvedRows(current)

      for (const task of approved) {
        const all = rowsFor(current, task)
        const rows = all.filter((row) => spec.kinds.includes(row.kind))

        if (rows.length === 0) {
          const earlyClose = spec.allowEarlyClose && (EARLY_CLOSE.test(task.statusRaw) || all.some((row) => EARLY_CLOSE.test(row.verdict)))
          if (earlyClose) continue
          if (unresolved) unknowns.push({ deliverable: task.id, reason: "unknown-deliverable" })
          else {
            findings.push({
              deliverable: task.id,
              code: spec.code,
              detail: `${task.id} is approved but no ${spec.label} row is recorded for it`,
            })
          }
          continue
        }

        if (!rows.some((row) => PASS.test(row.verdict))) {
          findings.push({
            deliverable: task.id,
            code: `${spec.code}-not-pass`,
            detail: `${task.id} ${spec.label} row does not record PASS (last verdict: "${rows[rows.length - 1].verdict}")`,
          })
        }
      }

      return { findings, unknowns }
    },
  }
}

/** G1 - an approved deliverable must have its build-side evidence row. */
const G1 = evidenceRule({
  id: "G1",
  title: "Approved deliverable has build/gate evidence that passed",
  // Ledgers legitimately record the build-side gate as `build-1 … build-6`.
  kinds: ["gate", "build"],
  code: "gate-row-missing",
  label: "gate",
})

/** G2 - the approved SHA has its own approve run, unless it closed early. */
const G2 = evidenceRule({
  id: "G2",
  title: "Approved deliverable has its own approve run",
  kinds: ["approve"],
  code: "approve-row-missing",
  label: "approve",
  allowEarlyClose: true,
})

/**
 * G7 - a certified plan cannot carry a deliverable that is escalated or blocked.
 *
 * Certification in this repo records a *deployed batch* (health rows), not "the
 * whole backlog is approved": plans legitimately certify while later deliverables
 * are still pending. Only escalation or blockage is an unambiguous contradiction,
 * so pending deliverables are not reported — a rule that fires on 14 of 21
 * certified plans is noise, not signal.
 */
const G7: Rule = {
  id: "G7",
  title: "Certified plan has no escalated or blocked deliverable",
  severity: "C",
  applies: ({ current }) => current.certified,
  evaluate({ current }): RuleResult {
    if (current.tasks.length === 0) return { unknowns: [{ reason: "section-missing" }] }

    return {
      findings: current.tasks
        .filter((task) => task.status === "escalated" || task.status === "blocked")
        .map((task) => ({
          deliverable: task.id,
          code: "certified-with-blocked-deliverable",
          detail: `plan is certified but ${task.id} is ${task.status}`,
        })),
    }
  },
}

/** Review rows ordered by their ordinal; gate/build/approve rows are not rounds. */
function reviewRows(plan: PlanSnapshot): PlanRound[] {
  return plan.rounds
    .filter((row) => row.kind === "review" && row.reviewNumber !== undefined)
    .sort((left, right) => (left.reviewNumber ?? 0) - (right.reviewNumber ?? 0))
}

/** A plan counts as escalated when any of its three records say so. */
function hasEscalation(plan: PlanSnapshot): boolean {
  if ((plan.escalationCount ?? 0) > 0) return true
  if (plan.tasks.some((task) => task.status === "escalated")) return true
  return plan.rounds.some((row) => /escalat/i.test(row.verdict))
}

const REVERT = /revert|reverted|git revert/i

/** A dash placeholder means "not recorded", which is absence, not content. */
function isEmptyField(value: string | undefined): boolean {
  return !value || value.trim().length === 0 || /^[—–-]+$/.test(value.trim())
}

/** G3 - an approved deliverable must record the command that proves it. */
const G3: Rule = {
  id: "G3",
  title: "Approved deliverable records a verification command",
  severity: "C",
  applies: ({ current }) => approvedTasks(current).length > 0,
  evaluate({ current }): RuleResult {
    const findings: FindingDraft[] = []
    const unknowns: { deliverable?: string; reason: UnknownReason }[] = []

    for (const task of approvedTasks(current)) {
      if (!isEmptyField(task.verification)) continue
      if (!task.aligned) unknowns.push({ deliverable: task.id, reason: "row-shifted" })
      else
        findings.push({
          deliverable: task.id,
          code: "verification-missing",
          detail: `${task.id} is approved but records no verification command`,
        })
    }
    return { findings, unknowns }
  },
}

/** G4 - progress: two consecutive rounds without net gain need an escalation. */
const G4: Rule = {
  id: "G4",
  title: "Review rounds make progress (net >= 1) or escalate",
  severity: "M",
  applies: ({ current }) => reviewRows(current).length >= 2,
  evaluate({ current }): RuleResult {
    if (current.roundColumns === "partial") return { unknowns: [{ reason: "column-absent" }] }

    const rows = reviewRows(current)
    if (rows.some((row) => row.net === undefined)) return { unknowns: [{ reason: "non-numeric-cell" }] }
    if (hasEscalation(current)) return {}

    let strikes = 0
    for (const row of rows) {
      if ((row.net ?? 0) <= 0) strikes += 1
      else strikes = 0
      if (strikes >= 2) {
        return {
          findings: [
            {
              deliverable: row.deliverableId,
              code: "no-progress",
              detail: `${strikes} consecutive review rounds with net <= 0 and no escalation recorded`,
            },
          ],
        }
      }
    }
    return {}
  },
}

/** G5 - the hard cap: a third review round means round two should have escalated. */
const G5: Rule = {
  id: "G5",
  title: "Review rounds respect the hard cap of two",
  severity: "C",
  applies: () => true,
  evaluate({ current }): RuleResult {
    const rows = reviewRows(current)
    if (rows.length === 0) return { unknowns: [{ reason: "section-missing" }] }
    const highest = rows[rows.length - 1]
    if ((highest.reviewNumber ?? 0) < 3) return {}
    // Escalating at the cap is the compliant path, not a violation.
    if (hasEscalation(current)) return {}

    return {
      findings: [
        {
          deliverable: highest.deliverableId,
          code: "round-cap-exceeded",
          detail: `review round ${highest.reviewNumber} exists with no escalation recorded (cap is 2)`,
        },
      ],
    }
  },
}

/** G6 - a fix that creates more findings than it closes should be reverted. */
const G6: Rule = {
  id: "G6",
  title: "Fixes do not create more findings than they close",
  severity: "M",
  applies: ({ current }) => reviewRows(current).length > 0,
  evaluate({ current }): RuleResult {
    if (current.roundColumns === "partial") return { unknowns: [{ reason: "column-absent" }] }

    const rows = reviewRows(current)
    if (rows.some((row) => row.closed === undefined || row.new === undefined)) {
      return { unknowns: [{ reason: "non-numeric-cell" }] }
    }

    const findings: FindingDraft[] = []
    for (const row of rows) {
      const closed = row.closed ?? 0
      const opened = row.new ?? 0
      // `closed: 0` with new findings is the worst case, not a row to skip.
      if (opened <= 0) continue
      if (opened < 2 * closed) continue
      if (REVERT.test(row.verdict)) continue
      findings.push({
        deliverable: row.deliverableId,
        id: row.round,
        code: "fix-net-negative",
        detail: `round ${row.round}: closed ${closed}, opened ${opened} (>= 2x) with no revert recorded`,
      })
    }
    return { findings }
  },
}

/** G8 - certification requires four clean perspectives. */
const G8: Rule = {
  id: "G8",
  title: "Final review covered four perspectives with no open C/M",
  severity: "C",
  applies: ({ current }) => current.certified,
  evaluate({ current }): RuleResult {
    if (!current.sections.finalReview) return { unknowns: [{ reason: "no-final-review-section" }] }

    const last = current.finalReview[current.finalReview.length - 1]
    const perspectives = Object.keys(last.perspectives)
    const findings: FindingDraft[] = []

    if (perspectives.length < 4) {
      findings.push({
        code: "perspectives-missing",
        detail: `deciding round ${last.round} records ${perspectives.length} perspective(s): ${perspectives.join(", ") || "none"}`,
      })
    }
    const openC = last.openCritical ?? 0
    const openM = last.openMajor ?? 0
    if (openC > 0 || openM > 0) {
      findings.push({
        code: "final-review-open-findings",
        detail: `deciding round ${last.round} left ${openC} C and ${openM} M open`,
      })
    }
    return { findings }
  },
}

/** G9 - the budget cannot be exceeded and the reserves are untouchable. */
const G9: Rule = {
  id: "G9",
  title: "Budget respects caps and reserves",
  severity: "C",
  applies: () => true,
  evaluate({ current }): RuleResult {
    if (!current.sections.budget) return { unknowns: [{ reason: "section-missing" }] }

    const findings: FindingDraft[] = []
    let numeric = 0

    for (const line of current.budget) {
      if (line.capValue !== undefined && line.usedValue !== undefined) {
        numeric += 1
        if (line.usedValue > line.capValue) {
          findings.push({
            id: line.unit,
            code: "budget-exceeded",
            detail: `${line.unit}: used ${line.usedValue} of ${line.capValue}`,
          })
        }
      }
      if (/reserve/i.test(line.unit) && (line.usedValue ?? 0) > 0) {
        findings.push({
          id: line.unit,
          code: "reserve-consumed",
          detail: `${line.unit} is marked untouchable but records ${line.usedValue} used`,
        })
      }
    }

    // A reserve violation is a real finding even when the numeric columns are
    // unreadable: dropping it inside `unknown` would hide a C.
    if (numeric === 0) return { findings, unknowns: [{ reason: "non-numeric-cell" }] }
    return { findings }
  },
}

/** G10 - a certified plan cannot leave escalations open. */
const G10: Rule = {
  id: "G10",
  title: "Certified plan has no open escalations",
  severity: "C",
  applies: ({ current }) => current.certified,
  evaluate({ current }): RuleResult {
    if (current.escalationCount === null) return { unknowns: [{ reason: "section-missing" }] }
    if (current.escalationCount === 0) return {}

    return {
      findings: [
        {
          code: "certified-with-open-escalations",
          detail: `${current.escalationCount} open escalation(s) remain on a certified plan`,
        },
      ],
    }
  },
}

/** G11 - hygiene: every deliverable states what it will be judged on. */
const G11: Rule = {
  id: "G11",
  title: "Every deliverable records acceptance criteria",
  severity: "m",
  applies: () => true,
  evaluate({ current }): RuleResult {
    if (current.tasks.length === 0) return { unknowns: [{ reason: "section-missing" }] }
    if (!current.sections.acceptanceCriteria) return { unknowns: [{ reason: "column-absent" }] }

    return {
      findings: current.tasks
        .filter((task) => isEmptyField(task.acceptanceCriteria))
        .map((task) => ({
          deliverable: task.id,
          code: "acceptance-criteria-missing",
          detail: `${task.id} has no acceptance criteria`,
        })),
    }
  },
}

/** G12 - composition gap: a declared invariant that no verification mentions. */
const G12: Rule = {
  id: "G12",
  title: "Declared invariants are referenced by a verification",
  severity: "m",
  applies: ({ current }) => current.sections.invariants,
  evaluate({ current }): RuleResult {
    // A criterion can cite the invariant as legitimately as a verification can;
    // restricting this to `verification` accused 7 plans that do reference it.
    const haystack = current.tasks
      .map((task) => `${task.verification ?? ""} ${task.acceptanceCriteria ?? ""}`)
      .join(" ")
      .toLowerCase()

    return {
      findings: current.invariants
        .filter((id) => !haystack.includes(id.toLowerCase()))
        .map((id) => ({
          id,
          code: "invariant-unreferenced",
          detail: `${id} is declared but no deliverable verification references it`,
        })),
    }
  },
}

/** G13 - recorded commits must exist in a repository the machine can read. */
const G13: Rule = {
  id: "G13",
  title: "Recorded commits exist in a local repository",
  severity: "C",
  needs: ["sha"],
  applies: ({ current }) =>
    current.commitRows.length > 0 ||
    current.rounds.some((row) => (row.kind === "gate" || row.kind === "approve") && row.commit !== undefined),
  evaluate({ current, probes }): RuleResult {
    // Without a declared repository, "absent from every repo I know" is not a
    // claim this rule is entitled to make.
    if (!current.repoRoot) return { unknowns: [{ reason: "repo-not-local" }] }

    const shas = new Set<string>()
    const collect = (value: string | undefined) => {
      const sha = extractSha(value)
      if (sha) shas.add(sha)
    }
    for (const row of current.rounds) {
      if (row.kind === "gate" || row.kind === "approve") collect(row.commit)
    }
    for (const row of current.commitRows) collect(row.sha)
    if (shas.size === 0) return {}

    const findings: FindingDraft[] = []
    const reasons = new Set<UnknownReason>()

    for (const sha of shas) {
      const answer = probes.sha(sha)
      if (answer === "yes") continue
      if (answer === "no") {
        findings.push({
          id: sha.slice(0, 8),
          code: "sha-unresolved",
          detail: `commit ${sha.slice(0, 8)} is recorded but is not present in ${current.repoRoot}`,
        })
        continue
      }
      if (answer === "timeout") reasons.add("probe-timeout")
      else if (answer === "budget") reasons.add("probe-budget-exceeded")
      else reasons.add("git-unavailable")
    }

    return { findings, unknowns: Array.from(reasons).map((reason) => ({ reason })) }
  },
}

/** G14 - files the ledger cites under `evidence/` must exist. */
const G14: Rule = {
  id: "G14",
  title: "Cited evidence files exist",
  severity: "M",
  needs: ["file"],
  applies: ({ current }) => current.evidenceRefs.length > 0,
  evaluate({ current, probes }): RuleResult {
    // Without the folder the citation cannot be checked at all; say so once.
    if (!current.hasEvidenceDir) return { unknowns: [{ reason: "no-evidence-dir" }] }

    const answers = current.evidenceRefs.map((ref) => ({ ref, answer: probes.file(ref) }))
    const findings: FindingDraft[] = answers
      .filter(({ answer }) => answer.checked && !answer.exists)
      .map(({ ref }) => ({
        id: ref,
        code: "evidence-file-missing",
        detail: `${ref} is cited but does not exist`,
      }))
    // An unchecked ref is not a missing ref.
    const unchecked = answers.some(({ answer }) => !answer.checked)

    return { findings, unknowns: unchecked ? [{ reason: "probe-budget-exceeded" }] : [] }
  },
}

/** The catalogue. */
export const RULES: readonly Rule[] = [
  G1, G2, G3, G4, G5, G6, G7, G8, G9, G10, G11, G12, G13, G14,
]
