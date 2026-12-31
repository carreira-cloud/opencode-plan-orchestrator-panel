/**
 * Audit pipeline and gate-rule fixtures.
 *
 * The healthy fixture is the contract: a fully-evidenced plan produces no
 * findings. Every broken fixture changes exactly one thing, so a failure points
 * at one rule.
 */

import { describe, expect, test } from "bun:test"
import { auditPlan, emptyProbes, type Rule } from "../src/core/audit.ts"
import { snapshotFromMarkdown } from "../src/core/state.ts"
import { RULES } from "../src/core/rules/gates.ts"

const HEADER = "| id | goal | artefacts | acceptance criteria | verification | status |"
const SEPARATOR = "| --- | --- | --- | --- | --- | --- |"
const D1_ROW = "| D1 | first | `a.ts` | AC1 works | `bun test` | APPROVED |"
const D2_ROW = "| D2 | second | `b.ts` | AC2 works | `bun test` | pending |"
const BUILD_ROW = "| build | builder | BUILT | 0 | 0 | 0 | 0 | 0 |"
const GATE_ROW = "| gate | verifier | EVIDENCE: PASS | 0 | 0 | 0 | 0 | 0 |"
const APPROVE_ROW = "| approve | verifier | EVIDENCE: PASS | 0 | 0 | 0 | 0 | 0 |"

const HEALTHY = [
  "# Orchestration state — healthy",
  "",
  "## Delivery backlog",
  HEADER,
  SEPARATOR,
  D1_ROW,
  D2_ROW,
  "",
  "## Round ledger",
  "",
  "### D1 — first deliverable",
  "| round | model | verdict | open C | open M | closed | new | net |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
  BUILD_ROW,
  GATE_ROW,
  "| r1 | reviewer | APPROVED | 0 | 0 | 2 | 1 | 1 |",
  APPROVE_ROW,
  "",
  "## Budget (change requires user approval)",
  "| unit | cap | used | remaining |",
  "| --- | --- | --- | --- |",
  "| subagent runs | 48 | 3 | 45 |",
].join("\n")

const rule = (id: string): Rule => {
  const found = RULES.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`rule ${id} not registered`)
  return found
}

const outcome = (markdown: string, id: string) =>
  auditPlan(snapshotFromMarkdown("fixture", markdown)).rules.find((entry) => entry.id === id)!

describe("audit pipeline", () => {
  test("a healthy plan has no violations and no unknowns", () => {
    const audit = auditPlan(snapshotFromMarkdown("fixture", HEALTHY))
    expect(audit.findings).toEqual([])
    expect(audit.unknowns).toEqual([])
    expect(audit.verdict).toBe("pass")
  })

  test("marks rules that do not apply as na and excludes them from the verdict", () => {
    const audit = auditPlan(snapshotFromMarkdown("fixture", HEALTHY))
    const g7 = audit.rules.find((entry) => entry.id === "G7")!
    expect(g7.state).toBe("na")
  })

  test("violated outranks unknown in the rollup", () => {
    const mixed: Rule[] = [
      { id: "X1", title: "always unknown", severity: "C", applies: () => true, evaluate: () => ({ unknowns: [{ reason: "section-missing" }] }) },
      { id: "X2", title: "always violated", severity: "C", applies: () => true, evaluate: () => ({ findings: [{ code: "boom", detail: "boom" }] }) },
    ]
    expect(auditPlan(snapshotFromMarkdown("fixture", HEALTHY), { rules: mixed }).verdict).toBe("violated")
  })

  test("a throwing rule degrades to unknown: rule-error", () => {
    const broken: Rule[] = [
      {
        id: "X1",
        title: "throws",
        severity: "C",
        applies: () => true,
        evaluate: () => {
          throw new Error("boom")
        },
      },
    ]
    const audit = auditPlan(snapshotFromMarkdown("fixture", HEALTHY), { rules: broken })
    expect(audit.verdict).toBe("unknown")
    expect(audit.rules[0].reason).toBe("rule-error")
  })

  test("findings carry rule severity and a stable key", () => {
    const violating: Rule[] = [
      {
        id: "X1",
        title: "draft without severity",
        severity: "M",
        applies: () => true,
        evaluate: () => ({ findings: [{ deliverable: "D1", code: "c1", detail: "d" }] }),
      },
    ]
    const audit = auditPlan(snapshotFromMarkdown("fixture", HEALTHY), { rules: violating })
    expect(audit.findings[0]).toMatchObject({ key: "X1:D1:c1", ruleId: "X1", severity: "M" })
  })

  test("advisory findings of severity m leave the rule passing", () => {
    const advisory: Rule[] = [
      {
        id: "X1",
        title: "hygiene",
        severity: "m",
        applies: () => true,
        evaluate: () => ({ findings: [{ deliverable: "D1", code: "nit", detail: "nit" }] }),
      },
    ]
    const audit = auditPlan(snapshotFromMarkdown("fixture", HEALTHY), { rules: advisory })
    expect(audit.rules[0].state).toBe("pass")
    expect(audit.findings).toHaveLength(1)
  })

  test("exposes the empty probe bag for callers without probes", () => {
    expect(emptyProbes().sha("abc")).toBe("unavailable")
    expect(emptyProbes().file("/nope").exists).toBe(false)
  })
})

describe("G1 build-side evidence", () => {
  test("passes when the gate row records PASS", () => {
    expect(outcome(HEALTHY, "G1").state).toBe("pass")
  })

  test("accepts a build row with a green verdict", () => {
    const markdown = HEALTHY.replace(GATE_ROW, "| build-2 | verifier | gate green |")
    expect(outcome(markdown, "G1").state).toBe("pass")
  })

  test("violates when the approved deliverable has no gate row", () => {
    const markdown = HEALTHY.replace(`${BUILD_ROW}\n`, "").replace(GATE_ROW, "| r1 | reviewer | APPROVED |")
    const g1 = outcome(markdown, "G1")
    expect(g1.state).toBe("violated")
    expect(g1.findings[0].code).toBe("gate-row-missing")
  })

  test("violates when the gate row does not say PASS", () => {
    const markdown = HEALTHY.replace(GATE_ROW, "| gate | verifier | EVIDENCE: FAIL |")
    expect(outcome(markdown, "G1").findings[0].code).toBe("gate-row-missing-not-pass")
  })

  test("is unknown when there is no round ledger at all", () => {
    const markdown = HEALTHY.split("## Round ledger")[0]
    const g1 = outcome(markdown, "G1")
    expect(g1.state).toBe("unknown")
    expect(g1.reason).toBe("section-missing")
  })

  test("is na when nothing is approved", () => {
    const markdown = HEALTHY.replace("| `bun test` | APPROVED |", "| `bun test` | pending |")
    expect(outcome(markdown, "G1").state).toBe("na")
  })

  test("is unknown-deliverable when the ledger has unlinkable rows", () => {
    const markdown = [
      "# Orchestration state — x",
      "",
      "## Delivery backlog",
      HEADER,
      SEPARATOR,
      D1_ROW,
      "",
      "## Round ledger",
      "",
      "### a heading with no deliverable id",
      "| round | model | verdict |",
      "| --- | --- | --- |",
      GATE_ROW,
    ].join("\n")

    const g1 = outcome(markdown, "G1")
    expect(g1.state).toBe("unknown")
    expect(g1.findings).toEqual([])
  })
})

describe("G2 approve run", () => {
  test("passes when an approve row exists", () => {
    expect(outcome(HEALTHY, "G2").state).toBe("pass")
  })

  test("excuses a missing approve row when the plan closed early", () => {
    const markdown = HEALTHY.replace(D1_ROW, "| D1 | first | `a.ts` | AC1 works | `bun test` | APPROVED (early close r1, 0 C/0 M) |").replace(
      APPROVE_ROW,
      "",
    )
    expect(outcome(markdown, "G2").state).toBe("pass")
  })

  test("violates when approved without an approve row and without early close", () => {
    const markdown = HEALTHY.replace(APPROVE_ROW, "")
    const g2 = outcome(markdown, "G2")
    expect(g2.state).toBe("violated")
    expect(g2.findings[0].deliverable).toBe("D1")
  })
})

describe("G3 verification", () => {
  test("violates when an approved deliverable records no command", () => {
    const markdown = HEALTHY.replace("| AC1 works | `bun test` | APPROVED |", "| AC1 works | — | APPROVED |")
    const g3 = outcome(markdown, "G3")
    expect(g3.state).toBe("violated")
    expect(g3.findings[0].code).toBe("verification-missing")
  })

  test("is unknown when the row was shifted, because the cell may be misread", () => {
    const markdown = [
      "# Orchestration state — x",
      "",
      "## Delivery backlog",
      HEADER,
      SEPARATOR,
      "| D1 | first | `a | b` | AC1 | x | APPROVED |",
    ].join("\n")
    expect(outcome(markdown, "G3").state).toBe("unknown")
  })
})

const ROUNDS_HEADER = "| round | model | verdict | open C | open M | closed | new | net | commit |"
const ROUNDS_SEP = "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"

const withRounds = (rows: string[]) =>
  [
    "# Orchestration state — x",
    "",
    "## Delivery backlog",
    HEADER,
    SEPARATOR,
    D1_ROW,
    "",
    "## Round ledger",
    "",
    "### D1 — first",
    ROUNDS_HEADER,
    ROUNDS_SEP,
    ...rows,
  ].join("\n")

describe("G4 progress", () => {
  test("violates on two consecutive rounds without net gain", () => {
    const g4 = outcome(
      withRounds([
        "| r1 | reviewer | CHANGES_REQUESTED | 1 | 0 | 1 | 2 | -1 | `a` |",
        "| r2 | reviewer | CHANGES_REQUESTED | 1 | 0 | 0 | 1 | -1 | `b` |",
      ]),
      "G4",
    )
    expect(g4.state).toBe("violated")
    expect(g4.findings[0].code).toBe("no-progress")
  })

  test("passes when the plan escalated instead", () => {
    const markdown = `${withRounds([
      "| r1 | reviewer | CHANGES_REQUESTED | 1 | 0 | 1 | 2 | -1 | `a` |",
      "| r2 | reviewer | ESCALATED | 1 | 0 | 0 | 1 | -1 | `b` |",
    ])}\n\n## Open escalations\n- budget exhausted, three options attached\n`
    expect(outcome(markdown, "G4").state).toBe("pass")
  })

  test("is unknown when the numeric columns are absent", () => {
    const markdown = withRounds([
      "| r1 | reviewer | CHANGES_REQUESTED |",
      "| r2 | reviewer | CHANGES_REQUESTED |",
    ])
      .replace(ROUNDS_HEADER, "| round | model | verdict |")
      .replace(ROUNDS_SEP, "| --- | --- | --- |")
    const g4 = outcome(markdown, "G4")
    expect(g4.state).toBe("unknown")
    expect(g4.reason).toBe("column-absent")
  })
})

describe("G5 round cap", () => {
  const row = (n: number) => `| r${n} | reviewer | CHANGES_REQUESTED | 0 | 1 | 0 | 1 | -1 | \`s${n}\` |`

  test("violates on a third review round without escalation", () => {
    const g5 = outcome(withRounds([row(1), row(2), row(3)]), "G5")
    expect(g5.state).toBe("violated")
    expect(g5.findings[0].code).toBe("round-cap-exceeded")
  })

  test("passes when the third round was escalated", () => {
    const markdown = `${withRounds([row(1), row(2), row(3)])}\n\n## Open escalations\n- cap reached, awaiting decision\n`
    expect(outcome(markdown, "G5").state).toBe("pass")
  })

  test("passes at two rounds", () => {
    expect(outcome(withRounds([row(1), row(2)]), "G5").state).toBe("pass")
  })
})

describe("G6 bad fix", () => {
  test("violates when a fix opens at least twice what it closes", () => {
    const g6 = outcome(withRounds(["| r1 | reviewer | CHANGES_REQUESTED | 0 | 2 | 1 | 3 | -2 | `a` |"]), "G6")
    expect(g6.state).toBe("violated")
    expect(g6.findings[0].code).toBe("fix-net-negative")
  })

  test("passes when the revert was recorded", () => {
    const markdown = withRounds(["| r1 | reviewer | CHANGES_REQUESTED, git revert of the fix batch applied | 0 | 2 | 1 | 3 | -2 | `a` |"])
    expect(outcome(markdown, "G6").state).toBe("pass")
  })
})

describe("G8 final review", () => {
  const certified = (table: string[]) =>
    [
      "# Orchestration state — certified",
      "",
      "## Delivery backlog",
      HEADER,
      SEPARATOR,
      D1_ROW,
      "",
      "## Round ledger",
      "",
      "### D1 — first",
      "| round | model | verdict |",
      "| --- | --- | --- |",
      GATE_ROW,
      APPROVE_ROW,
      "",
      "## Final review",
      ...table,
      "",
      "Certified after LAB checks.",
    ].join("\n")

  test("passes with four perspectives and no open findings", () => {
    const markdown = certified([
      "| round | coherence | security | reliability | deploy | open C | open M |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "| 1 | APPROVED | APPROVED | APPROVED | APPROVED | 0 | 0 |",
    ])
    expect(outcome(markdown, "G8").state).toBe("pass")
  })

  test("violates with fewer than four perspectives", () => {
    const markdown = certified([
      "| round | coherence | security | open C | open M |",
      "| --- | --- | --- | --- | --- |",
      "| 1 | APPROVED | APPROVED | 0 | 0 |",
    ])
    expect(outcome(markdown, "G8").findings[0].code).toBe("perspectives-missing")
  })

  test("is unknown when certified without a final-review section", () => {
    const markdown = [
      "# Orchestration state — certified",
      "",
      "## Delivery backlog",
      HEADER,
      SEPARATOR,
      D1_ROW,
      "",
      "Certified.",
    ].join("\n")
    const g8 = outcome(markdown, "G8")
    expect(g8.state).toBe("unknown")
    expect(g8.reason).toBe("no-final-review-section")
  })
})

describe("G9 budget", () => {
  const budgeted = (rows: string[]) =>
    [
      "# Orchestration state — x",
      "",
      "## Budget (change requires user approval)",
      "| unit | cap | used | remaining |",
      "| --- | --- | --- | --- |",
      ...rows,
    ].join("\n")

  test("passes inside the caps", () => {
    expect(outcome(budgeted(["| deliverables | 5 | 2 | 3 |"]), "G9").state).toBe("pass")
  })

  test("violates when a cap is exceeded", () => {
    const g9 = outcome(budgeted(["| deliverables | 5 | 6 | 0 |"]), "G9")
    expect(g9.findings[0].code).toBe("budget-exceeded")
  })

  test("violates when an untouchable reserve is consumed", () => {
    const g9 = outcome(budgeted(["| final-review reserve | 18 | 2 | 16 |"]), "G9")
    expect(g9.findings[0].code).toBe("reserve-consumed")
  })

  test("is unknown, not na, when there is no budget table", () => {
    const noBudget = HEALTHY.split("## Budget")[0]
    const g9 = outcome(noBudget, "G9")
    expect(g9.state).toBe("unknown")
    expect(g9.reason).toBe("section-missing")
  })
})

describe("G10 escalations vs certification", () => {
  test("violates when a certified plan keeps escalations open", () => {
    const markdown = `${HEALTHY}\n\nCertified.\n\n## Open escalations\n- D2 blocked on credentials\n`
    const g10 = outcome(markdown, "G10")
    expect(g10.state).toBe("violated")
    expect(g10.findings[0].code).toBe("certified-with-open-escalations")
  })

  test("is unknown when the section is missing", () => {
    const markdown = `${HEALTHY}\n\nCertified.\n`
    expect(outcome(markdown, "G10").reason).toBe("section-missing")
  })
})

describe("G11 acceptance criteria", () => {
  test("flags a deliverable with no criteria as advisory", () => {
    const markdown = HEALTHY.replace("| AC1 works |", "| — |")
    const g11 = outcome(markdown, "G11")
    expect(g11.state).toBe("pass")
    expect(g11.findings[0].code).toBe("acceptance-criteria-missing")
  })

  test("is unknown when the backlog has no criteria column", () => {
    const markdown = [
      "# Orchestration state — x",
      "",
      "## Delivery backlog",
      "| id | goal | status |",
      "| --- | --- | --- |",
      D1_ROW.replace(/^\| D1 \| first \| `a\.ts` \| AC1 works \| `bun test` \|/, "| D1 | first |"),
    ].join("\n")
    const g11 = outcome(markdown, "G11")
    expect(g11.state).toBe("unknown")
    expect(g11.reason).toBe("column-absent")
  })
})

describe("G12 invariant coverage", () => {
  test("flags an invariant no verification references", () => {
    const markdown = `${HEALTHY}\n\n## Cross-cutting invariants\n| # | invariant | enforced by |\n| --- | --- | --- |\n| INV-9 | nobody checks this | — |\n`
    const g12 = outcome(markdown, "G12")
    expect(g12.state).toBe("pass")
    expect(g12.findings[0].code).toBe("invariant-unreferenced")
  })

  test("passes when the verification cites the invariant", () => {
    const markdown = HEALTHY.replace("| `bun test` | APPROVED |", "| `bun test` (INV-9) | APPROVED |").concat(
      "\n\n## Cross-cutting invariants\n| # | invariant | enforced by |\n| --- | --- | --- |\n| INV-9 | parity | check |\n",
    )
    expect(outcome(markdown, "G12").state).toBe("pass")
    expect(outcome(markdown, "G12").findings).toEqual([])
  })
})

describe("G7 certification coherence", () => {
  const certified = (status: string) =>
    HEALTHY.replace("| `bun test` | APPROVED |", `| \`bun test\` | ${status} |`).concat(
      "\n\nCertified after LAB checks.\n",
    )

  test("is na when the plan is not certified", () => {
    expect(outcome(HEALTHY, "G7").state).toBe("na")
  })

  test("does not read 'not certified' as certified", () => {
    const markdown = `${HEALTHY}\n\nNOT CERTIFIED — LAB checks failed.\n`
    expect(outcome(markdown, "G7").state).toBe("na")
  })

  test("passes when certified with a pending deliverable", () => {
    // Certification records a deployed batch; later deliverables may still be open.
    expect(outcome(certified("APPROVED"), "G7").state).toBe("pass")
  })

  test("violates when certified with a blocked deliverable", () => {
    const g7 = outcome(certified("APPROVED").replace("| D2 | second | `b.ts` | AC2 works | `bun test` | pending |", "| D2 | second | `b.ts` | AC2 works | `bun test` | blocked on credentials |"), "G7")
    expect(g7.state).toBe("violated")
    expect(g7.findings[0].code).toBe("certified-with-blocked-deliverable")
    expect(g7.findings[0].deliverable).toBe("D2")
  })

  test("violates when certified with an escalated deliverable", () => {
    const g7 = outcome(certified("APPROVED").replace("| pending |", "| ESCALATED |"), "G7")
    expect(g7.state).toBe("violated")
    expect(g7.findings[0].deliverable).toBe("D2")
  })
})

describe("reason discipline", () => {
  test("a passing or violating rule carries no reason", () => {
    const audit = auditPlan(snapshotFromMarkdown("fixture", HEALTHY))
    for (const outcome of audit.rules) {
      if (outcome.state === "unknown") continue
      expect(outcome.reason).toBeUndefined()
    }
  })
})

describe("finding keys", () => {
  test("two findings from one rule without a deliverable keep distinct keys", () => {
    const markdown = [
      "# Orchestration state — x",
      "",
      "## Delivery backlog",
      HEADER,
      SEPARATOR,
      D1_ROW,
      "",
      "## Cross-cutting invariants",
      "| # | invariant |",
      "| --- | --- |",
      "| INV-7 | never referenced |",
      "| INV-8 | also never referenced |",
    ].join("\n")

    const g12 = outcome(markdown, "G12")
    const keys = g12.findings.map((finding) => finding.key)
    expect(keys).toHaveLength(2)
    expect(new Set(keys).size).toBe(2)
    expect(keys.join(" ")).toContain("INV-7")
  })
})

describe("round 3 regressions", () => {
  test("G14 keeps one distinct key per missing file", () => {
    const markdown = [
      "# Orchestration state — x",
      "",
      "## Delivery backlog",
      HEADER,
      SEPARATOR,
      D1_ROW,
      "",
      "See `evidence/a.json` and `evidence/b.json`",
    ].join("\n")

    const snap = { ...snapshotFromMarkdown("fixture", markdown), hasEvidenceDir: true }
    const g14 = auditPlan(snap, {
      rules: [rule("G14")],
      probes: { sha: () => "unavailable", file: () => ({ exists: false, checked: true }) },
    }).rules[0]

    const keys = g14.findings.map((finding) => finding.key)
    expect(keys).toHaveLength(2)
    expect(new Set(keys).size).toBe(2)
  })

  test("G9 does not hide a reserve violation inside unknown", () => {
    const markdown = [
      "# Orchestration state — x",
      "",
      "## Delivery backlog",
      HEADER,
      SEPARATOR,
      D1_ROW,
      "",
      "## Budget (change requires user approval)",
      "| unit | cap | used | remaining |",
      "| --- | --- | --- | --- |",
      "| final-review reserve | 18 runs | 2 | 16 |",
    ].join("\n")

    const g9 = outcome(markdown, "G9")
    expect(g9.findings.map((finding) => finding.code)).toContain("reserve-consumed")
  })

  test("G6 fires when a round closed nothing and opened findings", () => {
    const g6 = outcome(withRounds(["| r1 | reviewer | CHANGES_REQUESTED | 0 | 3 | 0 | 3 | -3 | `a` |"]), "G6")
    expect(g6.state).toBe("violated")
  })

  test("G11 is unknown, not na, without a backlog", () => {
    const g11 = outcome("# Orchestration state — x\n\n## Assumptions\n- none\n", "G11")
    expect(g11.state).toBe("unknown")
    expect(g11.reason).toBe("section-missing")
  })
})
