/**
 * Renders plan state as Prometheus text exposition format (version 0.0.4).
 *
 * Kept free of I/O so it can be unit-tested against fixtures and reused by any
 * future exporter. Every metric is namespaced `plan_orchestrator_` and labelled
 * by `plan`, so one scrape covers every plan in the repository.
 */

import { TASK_STATUSES, taskCounts, type PlanSnapshot } from "./state.ts"
import type { PlanAudit, Severity } from "./audit.ts"

const NAMESPACE = "plan_orchestrator"

/** Escapes a Prometheus label value: backslash, double quote and newline. */
function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")
}

function labels(pairs: Record<string, string | undefined>): string {
  const rendered = Object.entries(pairs)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0)
    .map(([key, value]) => `${key}="${escapeLabel(value)}"`)
  return rendered.length > 0 ? `{${rendered.join(",")}}` : ""
}

/** Formats a number the way Prometheus expects: integers bare, fractions to 3 decimals. */
function num(value: number): string {
  return Number.isFinite(value) ? (Number.isInteger(value) ? String(value) : value.toFixed(3)) : "0"
}

interface Family {
  readonly name: string
  readonly type: "gauge" | "counter"
  readonly help: string
  readonly samples: string[]
}

export interface RenderOptions {
  /** Time spent collecting, exposed so a slow filesystem walk is visible in the scrape. */
  readonly durationMs?: number
  /** Scrape timestamp in epoch milliseconds; defaults to now. */
  readonly now?: number
  /**
   * Audit results keyed by plan slug.
   *
   * Optional on purpose: the exporter must remain usable without the auditor, and
   * the audit families are only emitted when the caller supplied results.
   */
  readonly audits?: ReadonlyMap<string, PlanAudit>
}

/**
 * Counts exposition renders in this process.
 *
 * Kept at module scope so the value is monotonic for the lifetime of the
 * listener, which is what a Prometheus counter is supposed to mean.
 */
let scrapes = 0

/** Builds the exposition text for a set of plan snapshots. */
export function renderMetrics(plans: readonly PlanSnapshot[], options: RenderOptions = {}): string {
  const now = options.now ?? Date.now()
  scrapes += 1
  const families: Family[] = []

  const push = (name: string, type: "gauge" | "counter", help: string, samples: string[]) => {
    if (samples.length > 0) families.push({ name: `${NAMESPACE}_${name}`, type, help, samples })
  }

  push("scrapes_total", "counter", "Collection passes over .orchestration served by this process.", [
    `${NAMESPACE}_scrapes_total ${scrapes}`,
  ])

  if (options.durationMs !== undefined) {
    push("scrape_duration_seconds", "gauge", "Time spent reading plan state from disk.", [
      `${NAMESPACE}_scrape_duration_seconds ${num(options.durationMs / 1000)}`,
    ])
  }

  push("scrape_timestamp_seconds", "gauge", "Collection timestamp.", [
    `${NAMESPACE}_scrape_timestamp_seconds ${num(Math.floor(now / 1000))}`,
  ])

  push("plans", "gauge", "Number of plan directories discovered under .orchestration.", [
    `${NAMESPACE}_plans ${plans.length}`,
  ])

  const goalSamples: string[] = []
  const updatedSamples: string[] = []
  const deliverableSamples: string[] = []
  const approvedSamples: string[] = []
  const statusSamples: string[] = []
  const taskSamples: string[] = []
  const roundSamples: string[] = []
  const finalReviewSamples: string[] = []
  const commitSamples: string[] = []
  const escalationSamples: string[] = []
  const budgetCap: string[] = []
  const budgetUsed: string[] = []
  const budgetRemaining: string[] = []
  const progressSamples: string[] = []
  const healthSamples: string[] = []
  const ruleStateSamples: string[] = []
  const auditFindingSamples: string[] = []
  const auditOpenSamples: string[] = []
  const auditCheckSamples: string[] = []
  const auditUnknownSamples: string[] = []
  const auditAdvisorySamples: string[] = []

  for (const plan of plans) {
    const planLabel = labels({ plan: plan.slug })
    const counts = taskCounts(plan)

    goalSamples.push(
      `${NAMESPACE}_plan_info${labels({
        plan: plan.slug,
        title: plan.title,
        branch: plan.branch,
        coordinator: plan.coordinator,
        plan_ref: plan.planRef,
      })} 1`,
    )

    if (plan.updatedAt > 0) {
      updatedSamples.push(`${NAMESPACE}_plan_last_updated_timestamp_seconds${planLabel} ${num(plan.updatedAt / 1000)}`)
    }

    deliverableSamples.push(`${NAMESPACE}_deliverables${planLabel} ${plan.deliverables}`)
    approvedSamples.push(`${NAMESPACE}_deliverables_approved${planLabel} ${plan.approved}`)

    const ratio = plan.deliverables > 0 ? plan.approved / plan.deliverables : 0
    progressSamples.push(`${NAMESPACE}_progress_ratio${planLabel} ${num(ratio)}`)

    for (const status of TASK_STATUSES) {
      // Zero series are emitted so `sum by (status)` stays stable as tasks move.
      statusSamples.push(`${NAMESPACE}_tasks${labels({ plan: plan.slug, status })} ${counts[status]}`)
    }

    for (const task of plan.tasks) {
      taskSamples.push(
        `${NAMESPACE}_task_info${labels({
          plan: plan.slug,
          id: task.id,
          status: task.status,
          goal: task.goal.slice(0, 200),
          builder: task.builder,
        })} 1`,
      )
    }

    roundSamples.push(`${NAMESPACE}_review_rounds_recorded${planLabel} ${plan.roundsRecorded}`)
    finalReviewSamples.push(`${NAMESPACE}_final_review_rounds${planLabel} ${plan.finalReviewRounds}`)
    // `null` means the plan has no commit table; exporting 0 would claim "no commits".
    if (plan.commits !== null) commitSamples.push(`${NAMESPACE}_commits${planLabel} ${plan.commits}`)
    escalationSamples.push(`${NAMESPACE}_open_escalations${planLabel} ${plan.escalations.length}`)

    const audit = options.audits?.get(plan.slug)
    if (audit) {
      for (const outcome of audit.rules) {
        // One state per applicable rule; `na` is the absence of a question.
        if (outcome.state === "na") continue
        ruleStateSamples.push(
          `${NAMESPACE}_audit_rule_state${labels({ plan: plan.slug, rule: outcome.id, state: outcome.state })} 1`,
        )
      }

      const perSeverity: Record<Severity, number> = { C: 0, M: 0, m: 0 }
      for (const finding of audit.findings) perSeverity[finding.severity] += 1
      for (const [severity, count] of Object.entries(perSeverity)) {
        if (count === 0) continue
        auditFindingSamples.push(
          `${NAMESPACE}_audit_findings${labels({ plan: plan.slug, severity })} ${count}`,
        )
      }

      // "Open" means actionable: advisories are counted separately so a plan that
      // only has hygiene notes never looks like it is failing.
      const blocking = audit.findings.filter((finding) => finding.severity !== "m").length
      auditOpenSamples.push(`${NAMESPACE}_audit_findings_open${planLabel} ${blocking}`)
      auditAdvisorySamples.push(`${NAMESPACE}_audit_advisories${planLabel} ${audit.findings.length - blocking}`)
      auditCheckSamples.push(
        `${NAMESPACE}_audit_checks${planLabel} ${audit.rules.filter((outcome) => outcome.state !== "na").length}`,
      )
      // Rules in state `unknown`, which is what the HELP says. Per-deliverable
      // unknown entries are a different (larger) number.
      auditUnknownSamples.push(
        `${NAMESPACE}_audit_unknown${planLabel} ${audit.rules.filter((outcome) => outcome.state === "unknown").length}`,
      )
    }

    for (const line of plan.budget) {
      const budgetLabels = labels({ plan: plan.slug, unit: line.unit })
      if (line.capValue !== undefined) budgetCap.push(`${NAMESPACE}_budget_cap${budgetLabels} ${num(line.capValue)}`)
      if (line.usedValue !== undefined) budgetUsed.push(`${NAMESPACE}_budget_used${budgetLabels} ${num(line.usedValue)}`)
      if (line.remainingValue !== undefined) {
        budgetRemaining.push(`${NAMESPACE}_budget_remaining${budgetLabels} ${num(line.remainingValue)}`)
      }
    }

    if (plan.warnings.length > 0) {
      healthSamples.push(`${NAMESPACE}_parse_warnings${planLabel} ${plan.warnings.length}`)
    }
  }

  push("plan_info", "gauge", "Plan metadata; always 1. Join other metrics to it on the plan label.", goalSamples)
  push("plan_last_updated_timestamp_seconds", "gauge", "Last modification time of the plan ledger.", updatedSamples)
  push("deliverables", "gauge", "Deliverables listed in the plan's delivery backlog.", deliverableSamples)
  push("deliverables_approved", "gauge", "Deliverables whose status resolves to approved.", approvedSamples)
  push("progress_ratio", "gauge", "Approved deliverables divided by total deliverables.", progressSamples)
  push("tasks", "gauge", "Deliverables grouped by canonical status.", statusSamples)
  push("task_info", "gauge", "Per-deliverable metadata; always 1. Carries the raw status label.", taskSamples)
  push("review_rounds_recorded", "gauge", "Review rounds present in the round ledger.", roundSamples)
  push("final_review_rounds", "gauge", "Rows in the final-review table.", finalReviewSamples)
  push("commits", "gauge", "Commits recorded in the ledger.", commitSamples)
  push("open_escalations", "gauge", "Open escalations awaiting a user decision.", escalationSamples)
  push("budget_cap", "gauge", "Budget ceiling per unit. Units that are formulas are omitted.", budgetCap)
  push("budget_used", "gauge", "Budget consumed per unit.", budgetUsed)
  push("budget_remaining", "gauge", "Budget left per unit.", budgetRemaining)
  push("parse_warnings", "gauge", "Ledger sections this exporter could not read as documented.", healthSamples)

  push("audit_rule_state", "gauge", "State of each applicable audit rule (pass, violated, unknown).", ruleStateSamples)
  push("audit_findings", "gauge", "Open audit findings by severity.", auditFindingSamples)
  push("audit_findings_open", "gauge", "Open findings of severity C or M.", auditOpenSamples)
  push("audit_advisories", "gauge", "Advisory (severity m) findings, which never block.", auditAdvisorySamples)
  push("audit_checks", "gauge", "Audit rules that applied to the plan.", auditCheckSamples)
  push("audit_unknown", "gauge", "Audit rules that could not decide for lack of evidence.", auditUnknownSamples)

  const output: string[] = []
  for (const family of families) {
    output.push(`# HELP ${family.name} ${family.help}`)
    output.push(`# TYPE ${family.name} ${family.type}`)
    output.push(...family.samples)
  }
  return `${output.join("\n")}\n`
}
