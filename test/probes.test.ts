/**
 * Probe-backed rules (G13/G14) and the probe resolver.
 *
 * Rules are tested with a literal probe bag, so the suite never depends on git.
 * The resolver itself is tested against a temporary directory.
 */

import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { auditPlan, emptyProbes, type ResolvedProbes } from "../src/core/audit.ts"
import { classifyGitError, probeTargets, resolveProbes } from "../src/core/probes.ts"
import { snapshotFromMarkdown } from "../src/core/state.ts"
import { RULES } from "../src/core/rules/index.ts"

const RULES_BY_ID = (id: string) => {
  const found = RULES.find((rule) => rule.id === id)
  if (!found) throw new Error(`missing rule ${id}`)
  return found
}

const probes = (answers: Record<string, "yes" | "no" | "unavailable" | "timeout">, files: Record<string, boolean> = {}): ResolvedProbes => ({
  sha: (sha) => answers[sha] ?? "unavailable",
  file: (path) => (path in files ? { exists: files[path], checked: true } : { exists: false, checked: false }),
})

const withRepo = (snapshot: ReturnType<typeof snapshotFromMarkdown>, repoRoot = "/repo") => ({ ...snapshot, repoRoot })

const commitLedger = (sha: string) =>
  [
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
    "| round | model | verdict | commit |",
    "| --- | --- | --- | --- |",
    `| gate | verifier | EVIDENCE: PASS | \`${sha}\` |`,
    "| approve | verifier | EVIDENCE: PASS | `` |",
    "",
    "## Commits",
    "| sha | scope | message subject |",
    "| --- | --- | --- |",
    `| \`${sha}\` | site | revamp |`,
  ].join("\n")

const outcome = (markdown: string, id: string, bag: ResolvedProbes) =>
  auditPlan(withRepo(snapshotFromMarkdown("fixture", markdown)), { probes: bag }).rules.find((entry) => entry.id === id)!

describe("probeTargets", () => {
  test("collects gate/approve commits and evidence refs", () => {
    const markdown = commitLedger("abcdef1234").concat("\n\nSee `evidence/row1.json` and evidence/cluster-state.txt\n")
    const targets = probeTargets(snapshotFromMarkdown("fixture", markdown))
    expect(targets.shas).toContain("abcdef1234")
    expect(targets.files).toContain("evidence/cluster-state.txt")
    expect(targets.files).toContain("evidence/row1.json")
  })
})

describe("G13 recorded commits", () => {
  test("passes when the SHA resolves", () => {
    const markdown = commitLedger("abcdef1234")
    expect(outcome(markdown, "G13", probes({ abcdef1234: "yes" })).state).toBe("pass")
  })

  test("violates when no readable repository knows the SHA", () => {
    const g13 = outcome(commitLedger("abcdef1234"), "G13", probes({ abcdef1234: "no" }))
    expect(g13.state).toBe("violated")
    expect(g13.findings[0].code).toBe("sha-unresolved")
  })

  test("is unknown when git is unavailable or slow", () => {
    const unavailable = outcome(commitLedger("abcdef1234"), "G13", probes({ abcdef1234: "unavailable" }))
    expect(unavailable.state).toBe("unknown")
    expect(unavailable.reason).toBe("git-unavailable")

    const slow = outcome(commitLedger("abcdef1234"), "G13", probes({ abcdef1234: "timeout" }))
    expect(slow.reason).toBe("probe-timeout")
  })
})

describe("G14 evidence files", () => {
  const markdown = commitLedger("abcdef1234").concat("\n\nSee evidence/row1.json\n")

  test("is unknown when the plan has no evidence directory", () => {
    const g14 = outcome(markdown, "G14", probes({}))
    expect(g14.state).toBe("unknown")
    expect(g14.reason).toBe("no-evidence-dir")
  })

  test("violates when a cited file is missing", () => {
    const snap = snapshotFromMarkdown("fixture", markdown)
    const withDir = { ...snap, hasEvidenceDir: true }
    const g14 = auditPlan(withDir, { probes: probes({}, { "evidence/row1.json": false }) }).rules.find((entry) => entry.id === "G14")!
    expect(g14.state).toBe("violated")
    expect(g14.findings[0].code).toBe("evidence-file-missing")
  })

  test("passes when every cited file exists", () => {
    const snap = snapshotFromMarkdown("fixture", markdown)
    const withDir = { ...snap, hasEvidenceDir: true }
    const g14 = auditPlan(withDir, { probes: probes({}, { "evidence/row1.json": true }) }).rules.find((entry) => entry.id === "G14")!
    expect(g14.state).toBe("pass")
  })
})

describe("resolveProbes", () => {
  test("answers file existence from disk and reports git as unavailable without repositories", async () => {
    const root = await mkdtemp(join(tmpdir(), "pop-probe-"))
    const planDir = join(root, ".orchestration", "demo")
    await mkdir(join(planDir, "evidence"), { recursive: true })
    await writeFile(join(planDir, "evidence", "row1.json"), "{}")

    const plan = { ...snapshotFromMarkdown("demo", "x", { directory: planDir }), evidenceRefs: ["evidence/row1.json"], hasEvidenceDir: true }
    const bag = await resolveProbes(plan, { root, budgetMs: 500 })

    expect(bag.file("evidence/row1.json").exists).toBe(true)
    expect(bag.file("evidence/missing.json").exists).toBe(false)
    // No git repository under the temporary root.
    expect(bag.sha("abcdef1234")).toBe("unavailable")
  })
})

describe("regressions found in review", () => {
  test("G14 is unknown, never violated, when no probe was resolved", () => {
    const markdown = commitLedger("abcdef1234").concat("\n\nSee evidence/row1.json\n")
    const snap = { ...snapshotFromMarkdown("fixture", markdown), hasEvidenceDir: true }
    const g14 = auditPlan(snap, { rules: [RULES_BY_ID("G14")], probes: emptyProbes() }).rules[0]

    expect(g14.state).toBe("unknown")
    expect(g14.reason).toBe("probe-budget-exceeded")
    expect(g14.findings).toEqual([])
  })

  test("a commit cell with prose does not yield a fabricated SHA", () => {
    const markdown = commitLedger("abcdef1234").replace(
      "| gate | verifier | EVIDENCE: PASS | `abcdef1234` |",
      "| gate | verifier | EVIDENCE: PASS | branch feat/x @ abc1234 |",
    )
    expect(probeTargets(snapshotFromMarkdown("fixture", markdown)).shas).not.toContain("bacfeaabc1234")
  })

  test("two candidate hashes in one cell are rejected rather than merged", () => {
    const markdown = commitLedger("abcdef1234").replace(
      "| gate | verifier | EVIDENCE: PASS | `abcdef1234` |",
      "| gate | verifier | EVIDENCE: PASS | `abcdef1` plus `1234567` |",
    )
    const targets = probeTargets(snapshotFromMarkdown("fixture", markdown)).shas
    expect(targets).not.toContain("abcdef11234567")
  })

  test("classifies git failures: timeout is not unavailable, 128 is absent", () => {
    expect(classifyGitError({ code: null, killed: true, signal: "SIGTERM" })).toBe("timeout")
    expect(classifyGitError({ code: 128 })).toBe("no")
    expect(classifyGitError({ code: "ENOENT" })).toBe("unavailable")
    expect(classifyGitError(null)).toBe("unavailable")
  })

  test("a file-only need never resolves SHAs", async () => {
    const root = await mkdtemp(join(tmpdir(), "pop-needs-"))
    const dir = join(root, ".orchestration", "demo")
    await mkdir(join(dir, "evidence"), { recursive: true })
    const plan = { ...snapshotFromMarkdown("demo", commitLedger("abcdef1234").concat("\n\nSee evidence/x.json\n"), { directory: dir }), hasEvidenceDir: true }
    const bag = await resolveProbes(plan, { root, needs: ["file"] })
    expect(bag.sha("abcdef1234")).toBe("unavailable")
  })
})

describe("G13 without a declared repository", () => {
  test("is unknown rather than accusing an unprobed repository", () => {
    const snapshot = snapshotFromMarkdown("fixture", commitLedger("abcdef1234"))
    const g13 = auditPlan(snapshot, { probes: probes({ abcdef1234: "no" }) }).rules.find((entry) => entry.id === "G13")!
    expect(g13.state).toBe("unknown")
    expect(g13.reason).toBe("repo-not-local")
    expect(g13.findings).toEqual([])
  })
})
