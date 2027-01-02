/**
 * Regression tests for the plan state parser.
 *
 * The fixtures mirror the awkward shapes found in real `.orchestration/state.md`
 * files: a shell pipeline inside a verification cell (extra `|`), a backlog row
 * that omits its status column, and a plan with a bullet-list backlog instead of
 * a table.
 */

import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  loadPlansNearby,
  normalizeStatus,
  parsePlanDoc,
  parseState,
  phaseCounts,
  planPhase,
  resolveDeliverableId,
  reviewNumberOf,
  roundKind,
  taskCounts,
  type PlanSnapshot,
  type PlanTask,
  type TaskStatus,
} from "../src/core/state.ts"
import { renderMetrics } from "../src/core/metrics.ts"

const HEADER = "| id | goal | artefacts | stack | builder | acceptance criteria | verification | deps | skills | status |"
const SEPARATOR = "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"

describe("normalizeStatus", () => {
  test("maps the documented vocabulary", () => {
    expect(normalizeStatus("pending")).toBe("pending")
    expect(normalizeStatus("in-progress")).toBe("in_progress")
    expect(normalizeStatus("**APPROVED** (r1, 0 C/0 M) — `6ee61b1`")).toBe("approved")
    expect(normalizeStatus("ESCALATED (blocking: missing credentials)")).toBe("escalated")
  })

  test("treats a missing or placeholder cell as unknown", () => {
    expect(normalizeStatus("")).toBe("other")
    expect(normalizeStatus("—")).toBe("other")
  })

  test("does not confuse a verdict with a keyword inside prose", () => {
    expect(normalizeStatus("gated on service restart")).toBe("blocked")
    expect(normalizeStatus("CERTIFIED")).toBe("approved")
  })
})

describe("parseState delivery backlog", () => {
  test("reads a well-formed backlog", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Delivery backlog",
        HEADER,
        SEPARATOR,
        "| D1 | Ship it | `src/a.ts` | ts | `builder` | AC | `bun test` | — | — | **APPROVED** (`abc1234`) |",
        "| D2 | Next | `src/b.ts` | ts | `builder` | AC | `bun lint` | D1 | — | pending |",
      ].join("\n"),
    )

    expect(state.tasks.map((task) => `${task.id}:${task.status}`)).toEqual(["D1:approved", "D2:pending"])
    expect(state.tasks[0].goal).toBe("Ship it")
  })

  test("keeps the status when a verification cell contains a shell pipeline", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Delivery backlog",
        HEADER,
        SEPARATOR,
        "| D1 | Deploy | `k8s` | yaml | `devops` | AC | `curl -s https://x | grep marker`; `kubectl get pods` | — | — | pending |",
      ].join("\n"),
    )

    expect(state.tasks).toHaveLength(1)
    expect(state.tasks[0].status).toBe("pending")
    expect(state.tasks[0].aligned).toBe(false)
    expect(state.warnings.join(" ")).toContain("cells, header has")
  })

  test("recovers a missing status from the round ledger", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Delivery backlog",
        HEADER,
        SEPARATOR,
        // No status cell, no skills cell: the row stops at `deps`.
        "| D1 | Ship it | `src/a.ts` | ts | `builder` | AC | `bun test` | — |",
        "",
        "## Round ledger",
        "",
        "### D1 — Ship it",
        "| round | model | verdict | evidence |",
        "| --- | --- | --- | --- |",
        "| r1 | reviewer | **APPROVED** | pass |",
      ].join("\n"),
    )

    expect(state.tasks[0].status).toBe("approved")
    expect(state.tasks[0].statusRaw).toContain("APPROVED")
  })

  test("falls back to deliverable headings when the backlog has no table", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Backlog",
        "",
        "### D1 — widen the rail",
        "- **Artefacto**: `src/a.css`",
        "- **Status**: COMPLETO",
        "",
        "### D2 — second task",
        "- **Goal**: something else",
        "",
        "## Rounds",
        "| Deliverable | Build | Review | Verdict |",
        "| --- | --- | --- | --- |",
        "| D2 | `abc` | round 1: **APPROVED** | `abc1234` |",
      ].join("\n"),
    )

    expect(state.tasks.map((task) => `${task.id}:${task.status}`)).toEqual(["D1:approved", "D2:approved"])
    expect(state.tasks[0].goal).toBe("widen the rail")
  })
})

describe("parseState backlog detail fields", () => {
  test("captures acceptance criteria and stack without confusing the two", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Delivery backlog",
        HEADER,
        SEPARATOR,
        "| D1 | Ship it | `src/a.ts` | `next` (TS) | `frontend-developer` | AC1 does X; AC2 does Y | `bun test` | D0 | `tdd` | pending |",
      ].join("\n"),
    )

    const [task] = state.tasks
    expect(task.acceptanceCriteria).toBe("AC1 does X; AC2 does Y")
    expect(task.stack).toBe("`next` (TS)".replace(/`/g, ""))
    expect(task.builder).toBe("frontend-developer")
    expect(task.verification).toBe("bun test")
    expect(task.deps).toBe("D0")
    expect(task.skills).toBe("tdd")
    expect(task.artefacts).toBe("src/a.ts")
  })

  test("maps Portuguese column headers", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Backlog",
        "| id | goal | critérios de aceitação | verificação | status |",
        "| --- | --- | --- | --- | --- |",
        "| D1 | Fazer | AC1 sim | `npm test` | pendente |",
      ].join("\n"),
    )

    const [task] = state.tasks
    expect(task.acceptanceCriteria).toBe("AC1 sim")
    expect(task.verification).toBe("npm test")
    expect(task.status).toBe("pending")
  })

  test("joins a numbered criteria list under its bullet", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Backlog",
        "",
        "### D1 — widen the rail",
        "- **Artefacto**: `src/a.css`",
        "- **Critérios de aceitação**:",
        "  1. third column becomes 400px",
        "  2. mobile drawer untouched",
        "- **Verificação**: `npm run lint`",
      ].join("\n"),
    )

    const [task] = state.tasks
    expect(task.acceptanceCriteria).toBe("third column becomes 400px; mobile drawer untouched")
    expect(task.artefacts).toBe("src/a.css")
    expect(task.verification).toBe("npm run lint")
  })

  test("does not attribute a second inline field to the first", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Backlog",
        "",
        "### D1 — task",
        "- **Dependências**: nenhuma. **Skills**: nenhuma obrigatória.",
      ].join("\n"),
    )

    const [task] = state.tasks
    expect(task.deps).toBe("nenhuma.")
    expect(task.skills).toBe("nenhuma obrigatória.")
  })

  test("leaves detail fields undefined on a shifted row instead of guessing", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Delivery backlog",
        HEADER,
        SEPARATOR,
        "| D1 | Deploy | `k8s` | yaml | `devops` | AC | `curl -s https://x | grep marker` | — | — | pending |",
      ].join("\n"),
    )

    const [task] = state.tasks
    expect(task.status).toBe("pending")
    expect(task.aligned).toBe(false)
    expect(task.acceptanceCriteria).toBeUndefined()
  })
})

describe("parseState budget and ledgers", () => {
  const state = parseState(
    [
      "# Orchestration state — demo",
      "",
      "## Budget (change requires user approval)",
      "| unit | cap | used | remaining |",
      "| --- | --- | --- | --- |",
      "| deliverables | 5 | 2 | 3 |",
      "| subagent runs | 6D+18 | 33 | 15 |",
      "| wall clock | 4 h | — | — |",
      "",
      "## Delivery backlog",
      HEADER,
      SEPARATOR,
      "| D1 | Ship it | `a` | ts | `b` | AC | `t` | — | — | APPROVED |",
      "",
      "## Round ledger",
      "### D1 — Ship it",
      "| round | model | verdict |",
      "| --- | --- | --- |",
      "| build | verifier | BUILT |",
      "| r1 | reviewer | APPROVED |",
      "",
      "## Final review",
      "| round | coherence | security |",
      "| --- | --- | --- |",
      "| 1 | APPROVED | APPROVED |",
      "",
      "## Commits",
      "| sha | scope | message subject |",
      "| --- | --- | --- |",
      "| `abc1234` | a | b |",
      "",
      "## Open escalations",
      "- <deliverable, round, blocking finding, question for the user>",
    ].join("\n"),
  )

  test("parses numeric budget cells and refuses formulas", () => {
    const byUnit = Object.fromEntries(state.budget.map((line) => [line.unit, line]))
    expect(byUnit.deliverables.capValue).toBe(5)
    expect(byUnit.deliverables.usedValue).toBe(2)
    expect(byUnit["subagent runs"].capValue).toBeUndefined()
    expect(byUnit["subagent runs"].usedValue).toBe(33)
    expect(byUnit["wall clock"].capValue).toBe(4)
  })

  test("counts rounds, final review rows and commits", () => {
    expect(state.rounds).toHaveLength(2)
    expect(state.finalReview).toHaveLength(1)
    expect(state.commitRows).toHaveLength(1)
  })

  test("ignores the template's placeholder escalation", () => {
    expect(state.escalations).toEqual([])
  })
  test("does not read 'none' or '(nenhuma)' as an open escalation", () => {
    const empty = parseState(
      "# Orchestration state — x\n\n## Open escalations\n- none\n",
    )
    const pt = parseState(
      "# Orchestration state — x\n\n## Open escalations\n- (nenhuma)\n",
    )
    expect(empty.escalations).toEqual([])
    expect(empty.escalationCount).toBe(0)
    expect(pt.escalations).toEqual([])
  })
})

describe("parsePlanDoc", () => {
  test("takes the first heading and prose paragraph", () => {
    const plan = parsePlanDoc("# Revamp the site\n\n## Non-goals\n\nNothing.\n")
    expect(plan.title).toBe("Revamp the site")
    expect(plan.goal).toBe("Nothing.")
  })
})

describe("renderMetrics", () => {
  const snapshot = {
    slug: "demo",
    directory: "/tmp/demo",
    title: 'Demo "quoted"',
    branch: "feat/x",
    coordinator: "orchestrator",
    tasks: [
      { id: "D1", goal: "Ship it", status: "approved" as const, statusRaw: "APPROVED", aligned: true },
      { id: "D2", goal: "Next", status: "pending" as const, statusRaw: "pending", aligned: true },
    ],
    budget: [{ unit: "deliverables", cap: "2", used: "1", remaining: "1", capValue: 2, usedValue: 1, remainingValue: 1 }],
    rounds: [],
    deliverables: 2,
    approved: 1,
    roundsRecorded: 0,
    finalReviewRounds: 0,
    commits: 0,
    escalations: [],
    updatedAt: 1_700_000_000_000,
    warnings: [],
  }

  const text = renderMetrics([snapshot], { durationMs: 4, now: 1_700_000_100_000 })

  test("emits one HELP/TYPE pair per family", () => {
    const types = text.split("\n").filter((line) => line.startsWith("# TYPE"))
    expect(types.length).toBe(new Set(types).size)
    expect(text).toContain("# TYPE plan_orchestrator_tasks gauge")
  })

  test("escapes quotes in label values", () => {
    expect(text).toContain('title="Demo \\"quoted\\""')
  })

  test("emits zero-valued status series for a stable shape", () => {
    expect(text).toContain('plan_orchestrator_tasks{plan="demo",status="approved"} 1')
    expect(text).toContain('plan_orchestrator_tasks{plan="demo",status="pending"} 1')
    expect(text).toContain('plan_orchestrator_tasks{plan="demo",status="escalated"} 0')
  })

  test("reports ratio and budget", () => {
    expect(text).toContain('plan_orchestrator_progress_ratio{plan="demo"} 0.500')
    expect(text).toContain('plan_orchestrator_budget_used{plan="demo",unit="deliverables"} 1')
  })

  test("handles an empty plan list", () => {
    expect(renderMetrics([])).toContain("plan_orchestrator_plans 0")
  })

  test("counts tasks per status", () => {
    const counts = taskCounts(snapshot)
    expect(counts.approved).toBe(1)
    expect(counts.pending).toBe(1)
    expect(counts.escalated).toBe(0)
  })
})

describe("round kinds", () => {
  test("maps the labels found in real ledgers", () => {
    expect(roundKind("build")).toBe("build")
    expect(roundKind("build #2")).toBe("build")
    expect(roundKind("gate")).toBe("gate")
    expect(roundKind("gate2")).toBe("gate")
    expect(roundKind("gate r0")).toBe("gate")
    expect(roundKind("approve")).toBe("approve")
    expect(roundKind("r1")).toBe("review")
    expect(roundKind("r1-code")).toBe("review")
    expect(roundKind("review r1")).toBe("review")
    expect(roundKind("2")).toBe("review")
    expect(roundKind("push")).toBe("other")
    expect(roundKind("—")).toBe("other")
  })

  test("extracts the review ordinal only from review rows", () => {
    expect(reviewNumberOf("r1")).toBe(1)
    expect(reviewNumberOf("r1-code")).toBe(1)
    expect(reviewNumberOf("review r3")).toBe(3)
    expect(reviewNumberOf("2")).toBe(2)
    expect(reviewNumberOf("gate")).toBeUndefined()
    expect(reviewNumberOf("push")).toBeUndefined()
  })
})

describe("deliverable association", () => {
  const ids = ["D1", "D3", "D3b", "D10", "PR #86 (webapp)"]

  test("prefers the longest id and refuses partial tokens", () => {
    expect(resolveDeliverableId("D3b — sub item", ids)).toBe("D3b")
    expect(resolveDeliverableId("D3 — third", ids)).toBe("D3")
    expect(resolveDeliverableId("D1 — first", ids)).toBe("D1")
    // `D1` must not swallow `D10`, and `D10` must resolve to itself.
    expect(resolveDeliverableId("D10 — tenth", ids)).toBe("D10")
    expect(resolveDeliverableId("PR #86 (webapp) — merged", ids)).toBe("PR #86 (webapp)")
  })

  test("leaves a final-review or empty heading unresolved", () => {
    expect(resolveDeliverableId("Final r1 MERGED — review", ids)).toBeUndefined()
    expect(resolveDeliverableId("", ids)).toBeUndefined()
    expect(resolveDeliverableId(undefined, ids)).toBeUndefined()
  })

  test("associates ledger rows and flags the unresolvable ones", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Delivery backlog",
        "| id | goal | status |",
        "| --- | --- | --- |",
        "| D1 | first | APPROVED |",
        "| D3b | sub | APPROVED |",
        "",
        "## Round ledger",
        "",
        "### D1 — first deliverable",
        "| round | model | verdict |",
        "| --- | --- | --- |",
        "| gate | verifier | EVIDENCE: PASS |",
        "",
        "### D3b — sub deliverable",
        "| round | model | verdict |",
        "| --- | --- | --- |",
        "| build | builder | BUILT |",
        "",
        "### stray heading with no id",
        "| round | model | verdict |",
        "| --- | --- | --- |",
        "| r1 | reviewer | APPROVED |",
      ].join("\n"),
    )

    const byId = state.rounds.map((row) => `${row.kind}:${row.deliverableId ?? "?"}`)
    expect(byId).toEqual(["gate:D1", "build:D3b", "review:?"])
    expect(state.warnings.join(" ")).toContain("not linked to a deliverable")
  })
})

describe("round tables", () => {
  test("ignores a table that is not a round ledger", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Delivery backlog",
        "| id | goal | status |",
        "| --- | --- | --- |",
        "| R1 | backup | APPROVED |",
        "",
        "## Gates",
        "",
        "### R1 — backup verification",
        "| backup | result |",
        "| --- | --- |",
        "| pg_dump | ok |",
      ].join("\n"),
    )

    expect(state.rounds).toEqual([])
    expect(state.sections.ledger).toBe(false)
  })

  test("records partial numeric columns instead of inventing zeroes", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Round ledger",
        "",
        "### D1 — task",
        "| round | model | verdict | open C | open M | fixes applied | commit |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "| r1 | reviewer | APPROVED | 0 | 0 | none | `abc1234` |",
      ].join("\n"),
    )

    expect(state.roundColumns).toBe("partial")
    const [row] = state.rounds
    expect(row.openCritical).toBe(0)
    expect(row.openMajor).toBe(0)
    expect(row.net).toBeUndefined()
    expect(row.closed).toBeUndefined()
    expect(row.kind).toBe("review")
    expect(row.reviewNumber).toBe(1)
  })

  test("reads the full numeric ledger", () => {
    const state = parseState(
      [
        "# Orchestration state — demo",
        "",
        "## Round ledger",
        "",
        "### D1 — task",
        "| round | model | verdict | open C | open M | closed | new | net | commit |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| r1 | reviewer | CHANGES_REQUESTED | 1 | 2 | 1 | 2 | -1 | `abc1234` |",
      ].join("\n"),
    )

    expect(state.roundColumns).toBe("full")
    const [row] = state.rounds
    expect(row.closed).toBe(1)
    expect(row.new).toBe(2)
    expect(row.net).toBe(-1)
    expect(row.commit).toBe("abc1234")
  })
})

describe("final review, invariants and commits", () => {
  const state = parseState(
    [
      "# Orchestration state — demo",
      "",
      "## Cross-cutting invariants",
      "| # | invariant | enforced by |",
      "| --- | --- | --- |",
      "| INV-1 | parity | check-i18n |",
      "| INV-2 | no CDN | check-no-external |",
      "",
      "## Final review",
      "| round | coherence | security | reliability | deploy | open C | open M |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "| 1 | APPROVED | APPROVED | CHANGES_REQUESTED | APPROVED | 0 | 1 |",
      "",
      "## Commits",
      "| sha | scope | message subject |",
      "| --- | --- | --- |",
      "| `abc1234` | site | revamp |",
    ].join("\n"),
  )

  test("keeps one verdict per perspective", () => {
    expect(state.finalReview).toHaveLength(1)
    expect(state.finalReview[0].perspectives).toEqual({
      coherence: "APPROVED",
      security: "APPROVED",
      reliability: "CHANGES_REQUESTED",
      deploy: "APPROVED",
    })
    expect(state.finalReview[0].openMajor).toBe(1)
  })

  test("collects declared invariants", () => {
    expect(state.invariants).toEqual(["INV-1", "INV-2"])
    expect(state.sections.invariants).toBe(true)
  })

  test("distinguishes an absent commit table from an empty one", () => {
    expect(state.commitRows).toHaveLength(1)
    expect(state.commitRows?.[0].sha).toBe("abc1234")
    expect(state.commitRows?.[0].scope).toBe("site")

    const withoutCommits = parseState("# Orchestration state — x\n\n## Assumptions\n- none\n")
    expect(withoutCommits.commitRows).toBeNull()
    expect(withoutCommits.escalationCount).toBeNull()
  })
})

describe("loadPlansNearby", () => {
  async function writePlan(directory: string, slug: string, mtime: Date): Promise<void> {
    const planDir = join(directory, ".orchestration", slug)
    await mkdir(planDir, { recursive: true })
    const statePath = join(planDir, "state.md")
    await writeFile(statePath, "# " + slug, "utf8")
    await utimes(statePath, mtime, mtime)
  }

  test("merges plans from the root and its immediate children", async () => {
    const parent = await mkdtemp(join(tmpdir(), "pop-nearby-"))
    await writePlan(parent, "parent-plan", new Date("2026-01-01T00:00:00Z"))
    await writePlan(join(parent, "nested-repo"), "child-plan", new Date("2026-01-02T00:00:00Z"))

    const plans = await loadPlansNearby(parent)
    expect(plans.map((plan) => plan.slug).sort()).toEqual(["child-plan", "parent-plan"])
  })

  test("orders merged plans by newest activity across roots", async () => {
    const parent = await mkdtemp(join(tmpdir(), "pop-nearby-"))
    await writePlan(parent, "old-plan", new Date("2026-01-01T00:00:00Z"))
    await writePlan(join(parent, "repo"), "new-plan", new Date("2026-01-02T00:00:00Z"))

    const plans = await loadPlansNearby(parent)
    expect(plans.map((plan) => plan.slug)).toEqual(["new-plan", "old-plan"])
  })

  test("returns just the root's plans when no child owns a plan directory", async () => {
    const parent = await mkdtemp(join(tmpdir(), "pop-nearby-"))
    await writePlan(parent, "solo-plan", new Date("2026-01-01T00:00:00Z"))
    await mkdir(join(parent, "child-without-plans"), { recursive: true })

    const plans = await loadPlansNearby(parent)
    expect(plans.map((plan) => plan.slug)).toEqual(["solo-plan"])
  })

  test("keeps same-named plans from different roots instead of collapsing them", async () => {
    const parent = await mkdtemp(join(tmpdir(), "pop-nearby-"))
    await writePlan(parent, "shared-slug", new Date("2026-01-01T00:00:00Z"))
    await writePlan(join(parent, "repo"), "shared-slug", new Date("2026-01-02T00:00:00Z"))

    const plans = await loadPlansNearby(parent)
    expect(plans).toHaveLength(2)
    expect(new Set(plans.map((plan) => plan.directory)).size).toBe(2)
  })
})


/* -------------------------------------------------------------------------- */
/* Plan listing phases                                                        */
/* -------------------------------------------------------------------------- */

describe("planPhase", () => {
  const task = (status: TaskStatus): PlanTask => ({
    id: "D1",
    goal: "Ship it",
    status,
    statusRaw: status,
    aligned: true,
  })
  const snapshot = (overrides: Partial<PlanSnapshot>): PlanSnapshot => ({
    slug: "demo",
    directory: "/tmp/demo",
    title: "Demo",
    tasks: [],
    budget: [],
    rounds: [],
    roundColumns: "full",
    finalReview: [],
    invariants: [],
    evidenceRefs: [],
    hasEvidenceDir: false,
    deliverables: 0,
    approved: 0,
    roundsRecorded: 0,
    finalReviewRounds: 0,
    commits: null,
    escalations: [],
    escalationCount: null,
    sections: {
      ledger: true,
      budget: false,
      finalReview: false,
      invariants: false,
      escalations: false,
      acceptanceCriteria: false,
      backlog: true,
    },
    certified: false,
    updatedAt: 0,
    warnings: [],
    ...overrides,
  })

  test("certified plans are closed even with deliverables left", () => {
    expect(planPhase(snapshot({ certified: true, deliverables: 3, approved: 1 }))).toBe("closed")
  })

  test("a fully approved backlog closes the plan", () => {
    expect(planPhase(snapshot({ deliverables: 2, approved: 2 }))).toBe("closed")
  })

  test("a plan with no approvals and no active work is open", () => {
    expect(planPhase(snapshot({ deliverables: 3, tasks: [task("pending")] }))).toBe("open")
  })

  test("in-progress, blocked or escalated work makes the plan on-going", () => {
    expect(planPhase(snapshot({ deliverables: 2, tasks: [task("in_progress")] }))).toBe("ongoing")
    expect(planPhase(snapshot({ deliverables: 2, tasks: [task("blocked")] }))).toBe("ongoing")
    expect(planPhase(snapshot({ deliverables: 2, tasks: [task("escalated")] }))).toBe("ongoing")
  })

  test("partial approval without active work is on-going", () => {
    expect(planPhase(snapshot({ deliverables: 3, approved: 1 }))).toBe("ongoing")
  })

  test("a plan with no backlog yet is open, not closed", () => {
    expect(planPhase(snapshot({}))).toBe("open")
  })
})

describe("phaseCounts", () => {
  const task = (status: TaskStatus): PlanTask => ({
    id: "D1",
    goal: "Ship it",
    status,
    statusRaw: status,
    aligned: true,
  })
  const snapshot = (overrides: Partial<PlanSnapshot>): PlanSnapshot => ({
    slug: "demo",
    directory: "/tmp/demo",
    title: "Demo",
    tasks: [],
    budget: [],
    rounds: [],
    roundColumns: "full",
    finalReview: [],
    invariants: [],
    evidenceRefs: [],
    hasEvidenceDir: false,
    deliverables: 0,
    approved: 0,
    roundsRecorded: 0,
    finalReviewRounds: 0,
    commits: null,
    escalations: [],
    escalationCount: null,
    sections: {
      ledger: true,
      budget: false,
      finalReview: false,
      invariants: false,
      escalations: false,
      acceptanceCriteria: false,
      backlog: true,
    },
    certified: false,
    updatedAt: 0,
    warnings: [],
    ...overrides,
  })

  test("counts each phase and the total", () => {
    const counts = phaseCounts([
      snapshot({ slug: "open-one" }),
      snapshot({ slug: "closed-one", certified: true }),
      snapshot({ slug: "ongoing-one", deliverables: 2, tasks: [task("in_progress")] }),
    ])
    expect(counts).toEqual({ all: 3, open: 1, ongoing: 1, closed: 1 })
  })

  test("an empty listing zeroes every phase", () => {
    expect(phaseCounts([])).toEqual({ all: 0, open: 0, ongoing: 0, closed: 0 })
  })
})
