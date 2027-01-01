/**
 * Read-only auditor for plan state.
 *
 * Computes the orchestrator's gate conditions from the ledger the parser
 * produces. It never writes, never blocks and never re-runs a command: it only
 * reports what the plan's own record proves, what it contradicts, and what it
 * does not record at all.
 *
 * The three states exist because the evidence is often missing rather than
 * wrong: `unknown` always carries a reason, so "I could not tell" is never
 * displayed as "it is fine".
 */

import type { PlanSnapshot } from "./state.ts"
import { RULES } from "./rules/index.ts"

export type RuleState = "pass" | "violated" | "unknown" | "na"

export type Severity = "C" | "M" | "m"

/** Closed set: extend deliberately, never ad hoc. */
export type UnknownReason =
  | "no-final-review-section"
  | "no-evidence-dir"
  | "repo-not-local"
  | "git-unavailable"
  | "row-shifted"
  | "section-missing"
  | "non-numeric-cell"
  | "column-absent"
  | "unknown-deliverable"
  | "rule-error"
  | "probe-timeout"
  | "probe-budget-exceeded"

/** A rule describes a defect; `detail` is human text and is not part of the key. */
export interface FindingDraft {
  readonly deliverable?: string
  /**
   * Disambiguates several findings a rule emits without a deliverable (one per
   * invariant, unit, sha or round). Without it the keys collide and the diff
   * silently loses all but one.
   */
  readonly id?: string
  readonly code: string
  readonly detail: string
  /** Defaults to the rule's severity; a rule may never escalate above it. */
  readonly severity?: Severity
}

export interface Finding extends FindingDraft {
  /** `${ruleId}:${deliverable ?? "_"}:${code}[:id]` - stable across reads, so diffs work. */
  readonly key: string
  readonly ruleId: string
  readonly severity: Severity
}

/** One stored reading, shaped by exactly what the drift rules need. */
export interface PreviousSnapshot {
  readonly hash: string
  readonly at: number
  readonly verdict: RuleState
  readonly findings: readonly { key: string; state: RuleState; severity: Severity }[]
  readonly counters: {
    readonly approved: number
    readonly approvedIds: readonly string[]
    readonly deliverables: number | null
    readonly rounds: number | null
    readonly commits: number | null
    readonly escalations: number | null
    readonly budgetUsed: Readonly<Record<string, number>>
  }
}

/** Called before probes are resolved, so it cannot depend on them. */
export interface ApplicabilityContext {
  readonly current: PlanSnapshot
  readonly previous?: PreviousSnapshot
}

/** Probe answers, already resolved; rules are synchronous and pure. */
export interface ResolvedProbes {
  sha(sha: string): "yes" | "no" | "unavailable" | "timeout" | "budget"
  /**
   * `checked: false` means the question was never asked (no probe phase, budget
   * exhausted). Rules must map that to `unknown`: an unchecked file is not a
   * missing file, and accusing on it is the one failure this auditor cannot afford.
   */
  file(path: string): { exists: boolean; checked: boolean }
}

export interface RuleContext extends ApplicabilityContext {
  readonly probes: ResolvedProbes
}

export interface RuleResult {
  readonly findings?: readonly FindingDraft[]
  /** Per-deliverable uncertainty; one bad row must not silence the whole rule. */
  readonly unknowns?: readonly { deliverable?: string; reason: UnknownReason }[]
}

export interface Rule {
  readonly id: string
  readonly title: string
  /** Severity of every finding this rule emits. */
  readonly severity: Severity
  /** Probe families to resolve for this rule; `sha` implies repo discovery. */
  readonly needs?: readonly ("sha" | "file")[]
  applies(context: ApplicabilityContext): boolean
  evaluate(context: RuleContext): RuleResult
}

export interface RuleOutcome {
  readonly id: string
  readonly title: string
  readonly severity: Severity
  readonly state: RuleState
  /** Rule-level reason; per-deliverable reasons live in `unknowns`. */
  readonly reason?: UnknownReason
  readonly unknowns: readonly { deliverable?: string; reason: UnknownReason }[]
  readonly findings: readonly Finding[]
}

export interface PlanAudit {
  readonly slug: string
  readonly verdict: RuleState
  readonly rules: readonly RuleOutcome[]
  readonly findings: readonly Finding[]
  readonly unknowns: readonly { ruleId: string; deliverable?: string; reason: UnknownReason }[]
}

export interface AuditOptions {
  readonly rules?: readonly Rule[]
  readonly previous?: PreviousSnapshot
  readonly probes?: ResolvedProbes
}

/** Probe bag for callers that have no probes yet (and for tests). */
/** Rule ids whose failure has already been logged; the spec wants one line, not one per scrape. */
const loggedFailures = new Set<string>()

export function emptyProbes(): ResolvedProbes {
  return {
    sha: () => "unavailable",
    file: () => ({ exists: false, checked: false }),
  }
}

function normalize(rule: Rule, draft: FindingDraft): Finding {
  return {
    ...draft,
    key: `${rule.id}:${draft.deliverable ?? "_"}:${draft.code}${draft.id ? `:${draft.id}` : ""}`,
    ruleId: rule.id,
    severity: draft.severity ?? rule.severity,
  }
}

/** State of one rule: a violation outranks uncertainty. */
function ruleState(findings: readonly Finding[], unknowns: readonly unknown[]): RuleState {
  if (findings.some((finding) => finding.severity === "C" || finding.severity === "M")) return "violated"
  if (unknowns.length > 0) return "unknown"
  return "pass"
}

/**
 * Evaluates every applicable rule against one plan.
 *
 * Each rule is isolated: a rule that throws degrades to `unknown: rule-error`
 * instead of taking down the scrape or the panel.
 */
export function auditPlan(plan: PlanSnapshot, options: AuditOptions = {}): PlanAudit {
  const rules = options.rules ?? RULES
  const probes = options.probes ?? emptyProbes()
  const base: ApplicabilityContext = { current: plan, previous: options.previous }

  const outcomes: RuleOutcome[] = []
  const allFindings: Finding[] = []
  const allUnknowns: { ruleId: string; deliverable?: string; reason: UnknownReason }[] = []

  for (const rule of rules) {
    let applies = true
    try {
      applies = rule.applies(base)
    } catch {
      applies = true
    }

    if (!applies) {
      outcomes.push({ id: rule.id, title: rule.title, severity: rule.severity, state: "na", unknowns: [], findings: [] })
      continue
    }

    let result: RuleResult
    try {
      result = rule.evaluate({ ...base, probes })
    } catch (failure) {
      if (!loggedFailures.has(rule.id)) {
        loggedFailures.add(rule.id)
        console.warn(`[plan-orchestrator-panel] rule ${rule.id} failed:`, failure)
      }
      outcomes.push({
        id: rule.id,
        title: rule.title,
        severity: rule.severity,
        state: "unknown",
        reason: "rule-error",
        unknowns: [{ reason: "rule-error" }],
        findings: [],
      })
      allUnknowns.push({ ruleId: rule.id, reason: "rule-error" })
      continue
    }

    const findings = (result.findings ?? []).map((draft) => normalize(rule, draft))
    const unknowns = result.unknowns ?? []
    const state = ruleState(findings, unknowns)
    // A reason only makes sense on `unknown`; on `pass`/`violated` it would be
    // rendered next to a ✔/✗ line and read as if the verdict were unclear.
    const reason = state === "unknown" ? (unknowns.find((entry) => entry.deliverable === undefined)?.reason ?? unknowns[0]?.reason) : undefined

    outcomes.push({ id: rule.id, title: rule.title, severity: rule.severity, state, reason, unknowns, findings })
    allFindings.push(...findings)
    for (const entry of unknowns) allUnknowns.push({ ruleId: rule.id, ...entry })
  }

  const states = outcomes.map((outcome) => outcome.state)
  const verdict: RuleState = states.includes("violated")
    ? "violated"
    : states.includes("unknown")
      ? "unknown"
      : states.includes("pass")
        ? "pass"
        : "na"

  return { slug: plan.slug, verdict, rules: outcomes, findings: allFindings, unknowns: allUnknowns }
}
