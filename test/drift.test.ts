/**
 * Drift rules: they only fire on transitions, and they refuse to guess when a
 * counter was unreadable on either side.
 */

import { describe, expect, test } from "bun:test"
import { auditPlan, type PreviousSnapshot } from "../src/core/audit.ts"
import { DR1, DR2, DR3 } from "../src/core/rules/drift.ts"
import { snapshotFromMarkdown } from "../src/core/state.ts"

const MARKDOWN = [
  "# Orchestration state — x",
  "",
  "## Delivery backlog",
  "| id | goal | acceptance criteria | verification | status |",
  "| --- | --- | --- | --- | --- |",
  "| D1 | first | AC1 | `bun test` | APPROVED |",
  "| D2 | second | AC2 | `bun test` | pending |",
  "",
  "## Round ledger",
  "",
  "### D1 — first",
  "| round | model | verdict | commit |",
  "| --- | --- | --- | --- |",
  "| gate | verifier | EVIDENCE: PASS | `abc1234` |",
  "| approve | verifier | EVIDENCE: PASS | `abc1234` |",
  "",
  "## Commits",
  "| sha | scope | message subject |",
  "| --- | --- | --- |",
  "| `abc1234` | site | revamp |",
].join("\n")

const previous = (overrides: Partial<PreviousSnapshot["counters"]> = {}): PreviousSnapshot => ({
  hash: "h0",
  at: 1,
  verdict: "pass",
  findings: [],
  counters: {
    approved: 0,
    approvedIds: [],
    deliverables: 2,
    rounds: 2,
    commits: 1,
    escalations: 0,
    budgetUsed: {},
    ...overrides,
  },
})

/** DR3 needs both escalation counters readable, so the base fixture records "none". */
const WITH_ESCALATIONS = MARKDOWN.concat("\n\n## Open escalations\n- none\n")

const run = (rule: typeof DR1, prev: PreviousSnapshot, markdown = WITH_ESCALATIONS) =>
  auditPlan(snapshotFromMarkdown("fixture", markdown), { rules: [rule], previous: prev }).rules[0]

describe("DR1 approval without evidence", () => {
  test("violates when a deliverable became approved with no new round or commit", () => {
    const outcome = run(DR1, previous())
    expect(outcome.state).toBe("violated")
    expect(outcome.findings[0].code).toBe("approval-without-evidence")
  })

  test("passes when a new commit landed", () => {
    const markdown = MARKDOWN.replace(
      "| `abc1234` | site | revamp |",
      "| `abc1234` | site | revamp |\n| `def5678` | site | fix |",
    )
    expect(run(DR1, previous(), markdown).state).toBe("pass")
  })

  test("is na when the previous commit count is unreadable", () => {
    expect(run(DR1, previous({ commits: null })).state).toBe("na")
  })
})

describe("DR2 budget regression", () => {
  const withBudget = MARKDOWN.concat(
    "\n\n## Budget\n| unit | cap | used | remaining |\n| --- | --- | --- | --- |\n| subagent runs | 48 | 33 | 15 |\n",
  )

  test("violates when recorded spend goes down", () => {
    const outcome = run(DR2, previous({ budgetUsed: { "subagent runs": 40 } }), withBudget)
    expect(outcome.state).toBe("violated")
    expect(outcome.findings[0].code).toBe("budget-decreased")
  })

  test("is na when the previous reading has no budget", () => {
    expect(run(DR2, previous(), withBudget).state).toBe("na")
  })

  test("is unknown, not pass, when the budget table disappeared", () => {
    // The rewritten-ledger case this rule exists for.
    const outcome = run(DR2, previous({ budgetUsed: { "subagent runs": 40 } }), MARKDOWN)
    expect(outcome.state).toBe("unknown")
    expect(outcome.reason).toBe("section-missing")
  })
})

describe("DR3 silent scope change", () => {
  test("violates when the deliverable count changes without an escalation", () => {
    const outcome = run(DR3, previous({ deliverables: 3 }))
    expect(outcome.state).toBe("violated")
    expect(outcome.findings[0].code).toBe("scope-changed-silently")
  })

  test("passes when an escalation explains the change", () => {
    const markdown = MARKDOWN.concat("\n\n## Open escalations\n- scope cut: D3 dropped, approved by operator\n")
    expect(run(DR3, previous({ deliverables: 3 }), markdown).state).toBe("pass")
  })

  test("is na when the previous escalation count is unreadable", () => {
    expect(run(DR3, previous({ escalations: null, deliverables: 3 })).state).toBe("na")
  })
})
