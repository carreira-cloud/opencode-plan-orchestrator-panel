/**
 * Probe-backed rules (G13/G14) and the probe resolver.
 *
 * Rules are tested with a literal probe bag, so the suite never depends on git.
 * The resolver itself is tested against a temporary directory.
 */

import { describe, expect, test } from "bun:test"
import { execFile, execFileSync } from "node:child_process"
import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { auditPlan, emptyProbes, type ResolvedProbes } from "../src/core/audit.ts"
import { classifyGitError, probeTargets, resolveProbes } from "../src/core/probes.ts"
import { snapshotFromMarkdown } from "../src/core/state.ts"
import { RULES } from "../src/core/rules/index.ts"

const run = promisify(execFile)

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

describe("describeBuild memoisation", () => {
  /**
   * r1 m-2: the commit identity must be one-shot per process — the code a
   * process runs cannot change without a restart. The fixture copies the core
   * modules into a throwaway git repository so HEAD can move under the test;
   * the subprocess ages the clock past the dirty TTL between the two
   * readings. Without the fix (TTL re-read of commit), the second reading
   * reports the NEW head — the stale-module symptom `/version` exists to
   * close.
   */
  test("commit identity is one-shot while the working tree is re-read", async () => {
    const root = await mkdtemp(join(tmpdir(), "pop-build-"))
    await cp(join(import.meta.dir, "..", "src", "core"), join(root, "src", "core"), { recursive: true })
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", root, "-c", "user.email=test@test", "-c", "user.name=test", ...args], { encoding: "utf8" })
    git("init", "-q")
    git("add", "-A")
    git("commit", "-q", "-m", "first")
    const firstHead = git("rev-parse", "HEAD").trim()

    const scriptPath = join(root, "probe.ts")
    await writeFile(
      scriptPath,
      [
        "const realNow = Date.now",
        "let offset = 0",
        "Date.now = () => realNow() + offset",
        "const { describeBuild } = await import(" + JSON.stringify(join(root, "src", "core", "probes.ts")) + ")",
        "const first = await describeBuild()",
        "const { execFileSync } = await import('node:child_process')",
        "execFileSync('git', ['-C', " + JSON.stringify(root) + ", '-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '--allow-empty', '-q', '-m', 'second'])",
        "offset += 61_000",
        "const second = await describeBuild()",
        "const head = execFileSync('git', ['-C', " + JSON.stringify(root) + ", 'rev-parse', 'HEAD']).toString().trim()",
        "console.log(JSON.stringify({ firstCommit: first.commit, secondCommit: second.commit, head }))",
      ].join("\n"),
      "utf8",
    )

    const { stdout } = await run(process.execPath, [scriptPath])
    const facts = JSON.parse(stdout) as { firstCommit: string | null; secondCommit: string | null; head: string }
    expect(facts.firstCommit).toBe(firstHead)
    expect(facts.head).not.toBe(firstHead) // HEAD really moved under the test
    expect(facts.secondCommit).toBe(firstHead) // one-shot: not re-read after the TTL
  })
})
