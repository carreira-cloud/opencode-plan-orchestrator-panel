/**
 * Regression tests for the plan hygiene module.
 *
 * The fixtures mirror the shapes found in the real `.orchestration/` corpus
 * (survey of 2027-01-01): a 3-cell append-only PR row against a 10-column
 * header, a row whose verification cell embeds a shell pipeline (extra `|`),
 * plans whose chronological log lives at the tail instead of under `## Log`,
 * and certified plans whose backlog cells were never updated.
 */

import { describe, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  applyHygieneFix,
  buildPlanPointer,
  detectIssues,
  detectIssuesInDirectory,
  fixMalformedRows,
  syncStaleCells,
  type HygieneSource,
} from "../src/core/hygiene.ts"
import { parseState } from "../src/core/state.ts"

const HEADER = "| id | goal | artefacts | stack | builder | acceptance criteria | verification | deps | skills | status |"
const SEPARATOR = "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
const DATE = "2027-01-01"

const VALID_ROW = "| D1 | Ship it | `src/a.ts` | ts | `builder` | AC | `bun test` | — | — | **APPROVED** (`abc1234`) |"
const PR_ROW = "| **PR #86** (webapp) | ship the thing | review pending |"
const PIPE_ROW =
  "| D2 | Deploy | `k8s` | yaml | `devops` | AC | `curl -s https://x | grep marker`; `kubectl get pods` | — | — | pending |"

const CERTIFIED = "# LAB certification\n\n- **Verdict:** **CERTIFIED** — health rows PASS with evidence.\n"
const NOT_CERTIFIED = "# LAB certification\n\n**PROD: NOT CERTIFIED** — nothing was touched.\n"

function stateMarkdown(options: { rows?: string[]; log?: string[]; planRef?: boolean } = {}): string {
  const rows = options.rows ?? [VALID_ROW]
  const log = options.log ?? ["- 2026-12-31: intake — backlog D1-D2, budget 40."]
  const lines = ["# Orchestration state — demo", ""]
  if (options.planRef !== false) lines.push("- **Plan ref:** `docs/plans/demo.md` (approved 2026-12-30)", "")
  lines.push(
    "## Delivery backlog",
    HEADER,
    SEPARATOR,
    ...rows,
    "",
    "## Log",
    "",
    ...log,
    "",
  )
  return lines.join("\n")
}

function source(
  overrides: Partial<HygieneSource> & { rows?: string[]; log?: string[]; planRef?: boolean } = {},
): HygieneSource {
  const { rows, log, planRef, ...rest } = overrides
  return { slug: "demo", stateText: stateMarkdown({ rows, log, planRef }), planFileExists: true, ...rest }
}

function staleOf(issues: ReturnType<typeof detectIssues>) {
  return issues.filter((issue) => issue.kind === "stale-candidate")
}

async function tempPlanDir(stateText: string, files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pop-hygiene-"))
  const directory = join(root, ".orchestration", "demo")
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "state.md"), stateText, "utf8")
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(directory, name), content, "utf8")
  }
  return directory
}

/* -------------------------------------------------------------------------- */
/* fixMalformedRows                                                            */
/* -------------------------------------------------------------------------- */

describe("fixMalformedRows", () => {
  test("moves a malformed row losslessly into the log", () => {
    const text = stateMarkdown({ rows: [VALID_ROW, PR_ROW] })
    const { text: fixed, moved } = fixMalformedRows(text, { date: DATE })

    // The full raw text is moved verbatim…
    expect(moved).toEqual([PR_ROW])
    expect(fixed).toContain(
      `- ${DATE}: **HIGIENE backlog — consolidação** | movida linha malformada «PR #86 (webapp)» (3 células vs header 10): ${PR_ROW}`,
    )
    // …gone from the table, valid rows byte-identical.
    const table = fixed.slice(0, fixed.indexOf("## Log"))
    expect(table).not.toContain("PR #86")
    expect(table).toContain(VALID_ROW)
    expect(parseState(fixed).tasks.map((task) => task.id)).toEqual(["D1"])
  })

  test("preserves a row whose cells embed backticks and pipes", () => {
    const text = stateMarkdown({ rows: [VALID_ROW, PIPE_ROW] })
    const { text: fixed, moved } = fixMalformedRows(text, { date: DATE })

    expect(moved).toEqual([PIPE_ROW])
    // Every backtick and every pipe of the raw row survives in the entry.
    expect(fixed).toContain(`: ${PIPE_ROW}`)
    expect(parseState(fixed).tasks.map((task) => task.id)).toEqual(["D1"])
  })

  test("moves several malformed rows, one log entry each", () => {
    const second = "| **PR #87** (go) | merge PR | merged |"
    const text = stateMarkdown({ rows: [VALID_ROW, PR_ROW, second] })
    const { text: fixed, moved } = fixMalformedRows(text, { date: DATE })

    expect(moved).toEqual([PR_ROW, second])
    expect(fixed.match(/HIGIENE backlog — consolidação/g)).toHaveLength(2)
    expect(parseState(fixed).tasks.map((task) => task.id)).toEqual(["D1"])
  })

  test("leaves a well-formed ledger byte-identical", () => {
    const clean = stateMarkdown({ rows: [VALID_ROW] })
    expect(fixMalformedRows(clean, { date: DATE })).toEqual({ text: clean, moved: [] })
  })

  test("handles a file that does not end with a newline", () => {
    const text = stateMarkdown({ rows: [VALID_ROW, PR_ROW] }).replace(/\n$/, "")
    const { text: fixed, moved } = fixMalformedRows(text, { date: DATE })

    expect(moved).toHaveLength(1)
    // The last original line is no longer glued to the appended entry.
    const lines = fixed.split("\n")
    const entryIndex = lines.findIndex((line) => line.includes("HIGIENE backlog"))
    expect(entryIndex).toBeGreaterThan(-1)
    expect(lines[entryIndex - 1].length).toBeGreaterThan(0)
    expect(fixed.endsWith("\n")).toBe(true)
    expect(fixed).toContain(PR_ROW)
  })

  test("keeps CRLF line endings", () => {
    const text = stateMarkdown({ rows: [VALID_ROW, PR_ROW] }).replaceAll("\n", "\r\n")
    const { text: fixed } = fixMalformedRows(text, { date: DATE })

    expect(fixed).toContain("\r\n")
    expect(fixed).not.toMatch(/[^\r]\n/)
    expect(fixed).toContain(PR_ROW)
  })
})

/* -------------------------------------------------------------------------- */
/* detectIssues                                                                */
/* -------------------------------------------------------------------------- */

describe("detectIssues", () => {
  test("reports malformed rows with both cell counts", () => {
    const issues = detectIssues(source({ rows: [VALID_ROW, PR_ROW] }))
    const malformed = issues.filter((issue) => issue.kind === "malformed-row")
    expect(malformed).toHaveLength(1)
    expect(malformed[0]).toMatchObject({
      kind: "malformed-row",
      slug: "demo",
      taskId: "PR #86 (webapp)",
      cells: 3,
      headerCells: 10,
    })
    expect(malformed[0].row).toBe(PR_ROW)
  })

  test("reports missing PLAN.md only when the file is absent", () => {
    expect(detectIssues(source({ planFileExists: false })).filter((issue) => issue.kind === "missing-plan-md")).toHaveLength(1)
    expect(detectIssues(source({ planFileExists: true })).filter((issue) => issue.kind === "missing-plan-md")).toHaveLength(0)
  })

  test("reports stale candidates only on certified plans", () => {
    const text = stateMarkdown({
      rows: ["| D1 | Ship it | `src/a.ts` | ts | `builder` | AC | `bun test` | — | — | pending |"],
    })
    const certified = detectIssues(source({ stateText: text, certificationText: CERTIFIED }))
    const notCertified = detectIssues(source({ stateText: text, certificationText: NOT_CERTIFIED }))
    const noFile = detectIssues(source({ stateText: text }))

    expect(staleOf(certified)).toHaveLength(1)
    expect(staleOf(notCertified)).toHaveLength(0)
    expect(staleOf(noFile)).toHaveLength(0)
  })

  test("does not propose evidence from a D10 log line for D1", () => {
    const text = stateMarkdown({
      rows: ["| D1 | Ship it | `src/a.ts` | ts | `builder` | AC | `bun test` | — | — | pending |"],
      log: ["- 2026-12-31: **D10 APPROVED** (merged `6ee61b1`)"],
    })
    const stale = staleOf(detectIssues(source({ stateText: text, certificationText: CERTIFIED })))
    expect(stale).toHaveLength(1)
    expect(stale[0].taskId).toBe("D1")
    expect(stale[0].evidence).toBeNull()
    expect(stale[0].reason).toContain("no log entry")
  })

  test("proposes the single distinct evidence entry, truncated to 300 chars", () => {
    const long = "x".repeat(400)
    const text = stateMarkdown({
      rows: ["| D1 | Ship it | `src/a.ts` | ts | `builder` | AC | `bun test` | — | — | pending |"],
      log: [`- 2026-12-31: **D1 APPROVED** — ${long}`],
    })
    const stale = staleOf(detectIssues(source({ stateText: text, certificationText: CERTIFIED })))
    expect(stale[0].evidence).not.toBeNull()
    expect(stale[0].evidence!.length).toBeLessThanOrEqual(300)
  })

  test("ambiguous evidence proposes nothing", () => {
    const text = stateMarkdown({
      rows: ["| D1 | Ship it | `src/a.ts` | ts | `builder` | AC | `bun test` | — | — | pending |"],
      log: ["- 2026-12-30: **D1 APPROVED** (r1)", "- 2026-12-31: **D1 APPROVED** (r2, different evidence)"],
    })
    const stale = staleOf(detectIssues(source({ stateText: text, certificationText: CERTIFIED })))
    expect(stale).toHaveLength(1)
    expect(stale[0].evidence).toBeNull()
    expect(stale[0].reason).toContain("ambiguous")
  })

  test("finds the log at the tail of the file when there is no ## Log heading", () => {
    const text = [
      "# Orchestration state — demo",
      "",
      "## Delivery backlog",
      HEADER,
      SEPARATOR,
      "| D1 | Ship it | `src/a.ts` | ts | `builder` | AC | `bun test` | — | — | pending |",
      "",
      "## PLAN CLOSED — demo",
      "",
      "- 2026-12-31: **D1 APPROVED** (merged `6ee61b1`)",
      "",
    ].join("\n")
    const stale = staleOf(detectIssues(source({ stateText: text, certificationText: CERTIFIED })))
    expect(stale).toHaveLength(1)
    expect(stale[0].evidence).toContain("D1 APPROVED")
  })
})

/* -------------------------------------------------------------------------- */
/* buildPlanPointer                                                            */
/* -------------------------------------------------------------------------- */

describe("buildPlanPointer", () => {
  test("states what it is, links the ledger, and records the plan ref", () => {
    const pointer = buildPlanPointer({ slug: "demo", planRef: "`docs/plans/demo.md`", certificationExists: true, date: DATE })
    expect(pointer).toContain("# Plan — demo")
    expect(pointer).toContain("state.md")
    expect(pointer).toContain("docs/plans/demo.md")
    expect(pointer).toContain("[LAB-CERTIFICATION.md](LAB-CERTIFICATION.md)")
    expect(pointer).toContain(`Generated by plan-orchestrator-panel hygiene on ${DATE}. Edit state.md, not this file.`)
  })

  test("omits the certification link when the file is absent and the ref when unknown", () => {
    const pointer = buildPlanPointer({ slug: "demo", certificationExists: false, date: DATE })
    expect(pointer).not.toContain("LAB-CERTIFICATION")
    expect(pointer).toContain("não registado no state.md")
  })
})

/* -------------------------------------------------------------------------- */
/* syncStaleCells                                                              */
/* -------------------------------------------------------------------------- */

describe("syncStaleCells", () => {
  const pendingRow = "| D1 | Ship it | `src/a.ts` | ts | `builder` | AC | `bun test` | — | — | pending |"
  const evidenceText = "- 2026-12-31: **D1 APPROVED** (gate PASS, merged `6ee61b1`)"

  function withEvidence(): { text: string; candidates: ReturnType<typeof staleOf> } {
    const text = stateMarkdown({ rows: [pendingRow], log: [evidenceText] })
    return { text, candidates: staleOf(detectIssues(source({ stateText: text, certificationText: CERTIFIED }))) }
  }

  test("syncs the cell and preserves the old text in the log entry", () => {
    const { text, candidates } = withEvidence()
    const result = syncStaleCells(text, candidates, { date: DATE })

    expect(result.synced).toHaveLength(1)
    expect(result.synced[0].old).toBe("pending")
    expect(result.synced[0].next).toContain(`célula sincronizada ${DATE} (higiene automática, evidência: log)`)
    expect(result.text).toContain(
      `- ${DATE}: **SYNC células de estado (higiene automática)** | D1: «pending» → «${result.synced[0].next}»`,
    )
    // The repaired row parses as approved and stays aligned with the header.
    const task = parseState(result.text).tasks[0]
    expect(task.status).toBe("approved")
    expect(task.aligned).toBe(true)
    expect(result.text).toContain(result.synced[0].next)
  })

  test("leaves ambiguous candidates untouched and reports them", () => {
    const text = stateMarkdown({
      rows: [pendingRow],
      log: ["- 2026-12-30: **D1 APPROVED** (r1)", "- 2026-12-31: **D1 APPROVED** (r2, different evidence)"],
    })
    const candidates = staleOf(detectIssues(source({ stateText: text, certificationText: CERTIFIED })))
    const result = syncStaleCells(text, candidates, { date: DATE })

    expect(result.synced).toHaveLength(0)
    expect(result.text).toBe(text)
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].reason).toContain("ambiguous")
  })

  test("substitutes a pipe inside the evidence so the row cannot re-malform", () => {
    const text = stateMarkdown({
      rows: [pendingRow],
      log: ["- 2026-12-31: **D1 APPROVED** | gate PASS `6ee61b1` — diff 1 file | clean"],
    })
    const candidates = staleOf(detectIssues(source({ stateText: text, certificationText: CERTIFIED })))
    expect(candidates[0].evidence).toContain("|")
    const result = syncStaleCells(text, candidates, { date: DATE })

    expect(result.synced).toHaveLength(1)
    // The repaired row still lines up with the 10-column header.
    const task = parseState(result.text).tasks[0]
    expect(task.aligned).toBe(true)
    expect(task.status).toBe("approved")
    // The log entry keeps the proposal readable.
    expect(result.text).toContain("gate PASS `6ee61b1` — diff 1 file | clean")
  })
})

/* -------------------------------------------------------------------------- */
/* Filesystem: applyHygieneFix + dry-run                                       */
/* -------------------------------------------------------------------------- */

describe("applyHygieneFix", () => {
  test("creates the pointer only when PLAN.md is missing, and never overwrites it", async () => {
    const directory = await tempPlanDir(stateMarkdown({ rows: [VALID_ROW, PR_ROW] }), {
      "LAB-CERTIFICATION.md": CERTIFIED,
    })
    const backups = join(directory, "..", "..", "backups")

    const first = await applyHygieneFix(directory, { date: DATE, backupRoot: backups })
    expect(first.planPointerCreated).toBe(true)
    expect(first.rowsMoved).toEqual([PR_ROW])
    const pointer = await readFile(join(directory, "PLAN.md"), "utf8")
    expect(pointer).toContain("# Plan — demo")
    expect(pointer).toContain("docs/plans/demo.md")
    expect(pointer).toContain("[LAB-CERTIFICATION.md](LAB-CERTIFICATION.md)")
    expect(pointer).toContain(`Generated by plan-orchestrator-panel hygiene on ${DATE}`)

    const second = await applyHygieneFix(directory, { date: "2027-02-02", backupRoot: backups })
    expect(second.planPointerCreated).toBe(false)
    expect(await readFile(join(directory, "PLAN.md"), "utf8")).toBe(pointer)
    await rm(dirname(directory), { recursive: true, force: true })
  })

  test("backs up the original state.md before replacing it", async () => {
    const original = stateMarkdown({ rows: [VALID_ROW, PR_ROW] })
    const directory = await tempPlanDir(original)
    const backups = join(directory, "..", "..", "backups")

    const result = await applyHygieneFix(directory, { date: DATE, backupRoot: backups })
    expect(result.backup).toBeDefined()
    expect(await readFile(result.backup!, "utf8")).toBe(original)
    expect(await readFile(join(directory, "state.md"), "utf8")).not.toBe(original)
    await rm(dirname(directory), { recursive: true, force: true })
  })

  test("syncs stale cells only behind the explicit opt-in", async () => {
    const text = stateMarkdown({
      rows: ["| D1 | Ship it | `src/a.ts` | ts | `builder` | AC | `bun test` | — | — | pending |"],
      log: ["- 2026-12-31: **D1 APPROVED** (gate PASS, merged `6ee61b1`)"],
    })
    const directory = await tempPlanDir(text, { "LAB-CERTIFICATION.md": CERTIFIED })
    const backups = join(directory, "..", "..", "backups")

    const reportOnly = await applyHygieneFix(directory, { date: DATE, backupRoot: backups })
    expect(reportOnly.synced).toHaveLength(0)
    expect(reportOnly.staleCandidates).toHaveLength(1)
    expect(await readFile(join(directory, "state.md"), "utf8")).toBe(text)

    const synced = await applyHygieneFix(directory, { date: DATE, backupRoot: backups, syncStale: true })
    expect(synced.synced).toHaveLength(1)
    expect(parseState(await readFile(join(directory, "state.md"), "utf8")).tasks[0].status).toBe("approved")
    await rm(dirname(directory), { recursive: true, force: true })
  })

  test("dry-run detection writes nothing", async () => {
    const directory = await tempPlanDir(stateMarkdown({ rows: [VALID_ROW, PR_ROW] }))
    const before = await readdir(directory)

    const issues = await detectIssuesInDirectory(directory)
    expect(issues.filter((issue) => issue.kind === "malformed-row")).toHaveLength(1)
    expect(issues.filter((issue) => issue.kind === "missing-plan-md")).toHaveLength(1)

    expect(await readdir(directory)).toEqual(before)
    expect(parseState(await readFile(join(directory, "state.md"), "utf8")).tasks).toHaveLength(2)
    await rm(dirname(directory), { recursive: true, force: true })
  })
})

/* -------------------------------------------------------------------------- */
/* CLI: exit codes and --json                                                  */
/* -------------------------------------------------------------------------- */

describe("bin/hygiene.ts", () => {
  const run = promisify(execFile)
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
  const cli = join(repoRoot, "bin", "hygiene.ts")

  async function cliFixture(): Promise<{ root: string; cleanup: () => Promise<void> }> {
    const root = await mkdtemp(join(tmpdir(), "pop-hygiene-cli-"))
    const directory = join(root, ".orchestration", "demo")
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, "state.md"), stateMarkdown({ rows: [VALID_ROW, PR_ROW] }), "utf8")
    // A helper directory without state.md, like the real corpus's bin/.
    await mkdir(join(root, ".orchestration", "bin"), { recursive: true })
    return { root, cleanup: () => rm(root, { recursive: true, force: true }) }
  }

  test("dry-run exits 1 when it finds issues and writes nothing", async () => {
    const { root, cleanup } = await cliFixture()
    try {
      const home = await mkdtemp(join(tmpdir(), "pop-hygiene-home-"))
      try {
        const failed = await run("bun", [cli, "--root", root], { env: { ...process.env, HOME: home } }).catch(
          (error: { code?: number; stdout?: string }) => ({ code: error.code ?? 1, stdout: error.stdout ?? "" }),
        )
        expect(failed.code).toBe(1)
        expect(failed.stdout).toContain("malformed-row")
        expect(failed.stdout).toContain("skipped bin")
        // The dry-run wrote no backup anywhere.
        const backupDir = join(home, ".local", "state", "opencode", "plan-orchestrator-panel", "hygiene-backups")
        expect(await readdir(backupDir).catch(() => [])).toHaveLength(0)
      } finally {
        await rm(home, { recursive: true, force: true })
      }
    } finally {
      await cleanup()
    }
  })

  test("--fix exits 0, repairs, and a later dry-run is clean", async () => {
    const { root, cleanup } = await cliFixture()
    try {
      const home = await mkdtemp(join(tmpdir(), "pop-hygiene-home-"))
      try {
        const fixed = await run("bun", [cli, "--root", root, "--fix"], { env: { ...process.env, HOME: home } })
        expect(fixed.stdout).toContain("row(s) moved to log")
        expect(fixed.stdout).toContain("PLAN.md pointer created")

        const state = await readFile(join(root, ".orchestration", "demo", "state.md"), "utf8")
        // Gone from the table — but preserved verbatim in the appended entry.
        const table = state.slice(0, state.indexOf("## Log"))
        expect(table).not.toContain("PR #86")
        expect(state).toContain("HIGIENE backlog — consolidação")
        expect(await readFile(join(root, ".orchestration", "demo", "PLAN.md"), "utf8")).toContain("# Plan — demo")
        // The backup landed under the overridden HOME.
        const backups = join(home, ".local", "state", "opencode", "plan-orchestrator-panel", "hygiene-backups")
        const runs = await readdir(backups)
        expect(runs).toHaveLength(1)
        expect(await readdir(join(backups, runs[0]))).toEqual(["demo.md"])

        // A resolved execFile carries no exit code: success IS exit 0 here.
        const clean = await run("bun", [cli, "--root", root], { env: { ...process.env, HOME: home } }).then(
          (result: { stdout?: string }) => ({ code: 0, stdout: result.stdout ?? "" }),
          (error: { code?: number; stdout?: string }) => ({ code: error.code ?? 1, stdout: error.stdout ?? "" }),
        )
        expect(clean.code).toBe(0)
        expect(clean.stdout).toContain("clean")
      } finally {
        await rm(home, { recursive: true, force: true })
      }
    } finally {
      await cleanup()
    }
  })

  test("--json reports machine-readable issues and totals", async () => {
    const { root, cleanup } = await cliFixture()
    try {
      const result = await run("bun", [cli, "--root", root, "--json"]).catch(
        (error: { code?: number; stdout?: string }) => ({ code: error.code ?? 1, stdout: error.stdout ?? "" }),
      )
      const report = JSON.parse(result.stdout) as {
        root: string
        mode: string
        plans: { slug: string; issues: unknown[] }[]
        totals: { malformedRows: number; missingPlanMd: number; skipped: number }
        exitCode: number
      }
      expect(report.mode).toBe("dry-run")
      expect(report.totals.malformedRows).toBe(1)
      expect(report.totals.missingPlanMd).toBe(1)
      expect(report.totals.skipped).toBe(1)
      expect(report.plans.find((plan) => plan.slug === "demo")?.issues).toHaveLength(2)
      expect(report.exitCode).toBe(1)
    } finally {
      await cleanup()
    }
  })
})
