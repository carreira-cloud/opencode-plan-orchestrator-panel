/**
 * Audit metric families.
 *
 * The exporter must emit one state per applicable rule, skip `na`, and agree with
 * the endpoint about what is open.
 */

import { describe, expect, test } from "bun:test"
import { auditPlan, type Rule } from "../src/core/audit.ts"
import { renderMetrics } from "../src/core/metrics.ts"
import { snapshotFromMarkdown } from "../src/core/state.ts"

const MARKDOWN = [
  "# Orchestration state — x",
  "",
  "## Delivery backlog",
  "| id | goal | acceptance criteria | verification | status |",
  "| --- | --- | --- | --- | --- |",
  "| D1 | first | AC1 | `bun test` | APPROVED |",
  "",
  "## Round ledger",
  "",
  "### D1 — first",
  "| round | model | verdict |",
  "| --- | --- | --- |",
  "| gate | verifier | EVIDENCE: PASS |",
  "| approve | verifier | EVIDENCE: PASS |",
].join("\n")

const plan = snapshotFromMarkdown("demo", MARKDOWN)
const rules: Rule[] = [
  { id: "X1", title: "passes", severity: "C", applies: () => true, evaluate: () => ({}) },
  { id: "X2", title: "violates", severity: "M", applies: () => true, evaluate: () => ({ findings: [{ code: "c", detail: "d" }] }) },
  { id: "X3", title: "unknown", severity: "C", applies: () => true, evaluate: () => ({ unknowns: [{ reason: "section-missing" }] }) },
  { id: "X4", title: "not applicable", severity: "C", applies: () => false, evaluate: () => ({}) },
]

const audit = auditPlan(plan, { rules })
const text = renderMetrics([plan], { audits: new Map([[plan.slug, audit]]), durationMs: 1, now: 1_700_000_000_000 })

describe("audit metrics", () => {
  test("emits one state series per applicable rule and skips na", () => {
    expect(text).toContain('plan_orchestrator_audit_rule_state{plan="demo",rule="X1",state="pass"} 1')
    expect(text).toContain('plan_orchestrator_audit_rule_state{plan="demo",rule="X2",state="violated"} 1')
    expect(text).toContain('plan_orchestrator_audit_rule_state{plan="demo",rule="X3",state="unknown"} 1')
    expect(text).not.toContain('rule="X4"')
  })

  test("counts findings by severity and reports the open total", () => {
    expect(text).toContain('plan_orchestrator_audit_findings{plan="demo",severity="M"} 1')
    expect(text).toContain('plan_orchestrator_audit_findings_open{plan="demo"} 1')
    expect(text).toContain('plan_orchestrator_audit_checks{plan="demo"} 3')
    expect(text).toContain('plan_orchestrator_audit_unknown{plan="demo"} 1')
  })

  test("separates advisories from blocking findings", () => {
    const advisory = auditPlan(plan, {
      rules: [{ id: "X1", title: "hygiene", severity: "m", applies: () => true, evaluate: () => ({ findings: [{ code: "c", detail: "d" }] }) }],
    })
    const rendered = renderMetrics([plan], { audits: new Map([[plan.slug, advisory]]) })
    expect(rendered).toContain('plan_orchestrator_audit_findings_open{plan="demo"} 0')
    expect(rendered).toContain('plan_orchestrator_audit_advisories{plan="demo"} 1')
  })

  test("audit_unknown counts rules, not per-deliverable entries", () => {
    const withEntries = auditPlan(plan, {
      rules: [
        {
          id: "X1",
          title: "one rule, two unknowns",
          severity: "C",
          applies: () => true,
          evaluate: () => ({ unknowns: [{ deliverable: "D1", reason: "unknown-deliverable" }, { deliverable: "D2", reason: "unknown-deliverable" }] }),
        },
      ],
    })
    const rendered = renderMetrics([plan], { audits: new Map([[plan.slug, withEntries]]) })
    expect(rendered).toContain('plan_orchestrator_audit_unknown{plan="demo"} 1')
  })

  test("declares one HELP/TYPE pair per audit family", () => {
    for (const family of ["audit_rule_state", "audit_findings", "audit_findings_open", "audit_checks", "audit_unknown", "audit_advisories"]) {
      expect(text).toContain(`# TYPE plan_orchestrator_${family} gauge`)
    }
  })

  test("omits the audit families when no results were supplied", () => {
    const plain = renderMetrics([plan])
    expect(plain).not.toContain("plan_orchestrator_audit_rule_state")
  })
})
