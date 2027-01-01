#!/usr/bin/env bun
/**
 * Plan hygiene CLI: reports (dry-run) or repairs the three diseases found in
 * `.orchestration/<slug>/state.md` — malformed backlog rows, missing `PLAN.md`,
 * stale status cells on certified plans.
 *
 *   bun bin/hygiene.ts [<slug>] [--root <dir>] [--fix] [--update-status] [--json]
 *
 * Default (no flags) is a dry-run: it reads, parses and reports — never
 * writes. `--fix` applies the structural repairs (TRACKING malformed rows moved
 * to the log + PLAN.md pointers; deliverable-shaped malformed rows are reported,
 * never moved) with a backup of every replaced `state.md`;
 * `--update-status` additionally applies stale-cell syncs with unambiguous log
 * evidence (it implies `--fix`). Exit 0 when clean or when a fix succeeded,
 * 1 when a dry-run found issues — so CI can gate on the corpus.
 */

import { readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { ORCHESTRATION_DIRNAME, resolveOrchestrationRoot } from "../src/core/state.ts"
import {
  applyHygieneFix,
  backupTimestamp,
  detectIssues,
  readPlanSource,
  type HygieneIssue,
  type HygieneFixResult,
} from "../src/core/hygiene.ts"

const USAGE = `plan hygiene — malformed backlog rows, PLAN.md pointers, evidenced status sync

  bun bin/hygiene.ts [<slug>] [options]

  <slug>                 only this plan (default: every plan under .orchestration/)
  --root <dir>           workspace root holding .orchestration/ (default: resolved from cwd)
  --fix                  apply structural hygiene: move TRACKING malformed rows into
                         the log (deliverable-shaped rows are reported, never moved),
                         create a missing PLAN.md pointer (state.md backed up first)
  --update-status        additionally apply stale-cell syncs with unambiguous log
                         evidence (implies --fix; never guesses)
  --json                 machine-readable report instead of the human one
  --help                 this text

Exit codes: 0 when the corpus is clean or when a fix succeeded, 1 when a
dry-run found issues (so CI can gate on it). Directories without state.md
(e.g. bin/) are skipped with a note. Paths accept ~ (expanded, never fed to
the filesystem raw).`

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function expandHome(value: string): string {
  if (value === "~") return homedir()
  if (value.startsWith("~/")) return join(homedir(), value.slice(2))
  return value
}

const argv = process.argv.slice(2)
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE)
  process.exit(0)
}

const fix = argv.includes("--fix")
const updateStatus = argv.includes("--update-status")
const json = argv.includes("--json")

let rootFlag: string | undefined
let slug: string | undefined
for (let i = 0; i < argv.length; i++) {
  const value = argv[i]
  if (value === "--root") {
    rootFlag = argv[i + 1]
    i++
    continue
  }
  if (value.startsWith("-")) continue
  slug ??= value
}

const root = rootFlag !== undefined ? expandHome(rootFlag) : await resolveOrchestrationRoot([process.cwd()])
const orchestration = join(root, ORCHESTRATION_DIRNAME)

let entries: Awaited<ReturnType<typeof readdir>>
try {
  entries = await readdir(orchestration, { withFileTypes: true })
} catch {
  console.error(`hygiene: no .orchestration/ under ${root} (pass --root <dir>)`)
  process.exit(2)
}

const names = entries
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
  .map((entry) => entry.name)
  .sort()

if (slug !== undefined && !names.includes(slug)) {
  console.error(`hygiene: no plan directory named "${slug}" under ${orchestration}`)
  process.exit(2)
}
const selected = slug !== undefined ? [slug] : names

interface PlanActions {
  readonly rowsMoved: readonly string[]
  /** Deliverable-shaped malformed rows — reported, never moved. */
  readonly rowsReported: readonly string[]
  readonly planPointerCreated: boolean
  readonly backup?: string
  readonly staleCandidates: readonly string[]
  readonly synced: readonly { taskId: string; old: string; next: string }[]
  readonly skipped: readonly { taskId: string; reason: string }[]
}

interface PlanReport {
  readonly slug: string
  readonly skipped?: string
  readonly issues: readonly HygieneIssue[]
  readonly actions?: PlanActions
}

const mode = fix || updateStatus ? (updateStatus ? "fix+update-status" : "fix") : "dry-run"
const timestamp = backupTimestamp()
const reports: PlanReport[] = []

for (const name of selected) {
  const directory = join(orchestration, name)
  const source = await readPlanSource(directory)
  if (!source) {
    reports.push({ slug: name, skipped: "no state.md", issues: [] })
    continue
  }

  const issues = detectIssues(source)
  let actions: PlanActions | undefined
  if (fix || updateStatus) {
    const result: HygieneFixResult = await applyHygieneFix(directory, {
      backupTimestamp: timestamp,
      syncStale: updateStatus,
    })
    actions = {
      rowsMoved: result.rowsMoved,
      rowsReported: result.rowsReported,
      planPointerCreated: result.planPointerCreated,
      backup: result.backup,
      staleCandidates: result.staleCandidates.map((candidate) => candidate.taskId),
      synced: result.synced,
      skipped: result.skipped,
    }
  }
  reports.push({ slug: name, issues, actions })
}

/* -------------------------------------------------------------------------- */
/* Totals                                                                      */
/* -------------------------------------------------------------------------- */

const scanned = reports.filter((report) => report.skipped === undefined)
const malformedRows = scanned.flatMap((report) => report.issues.filter((issue) => issue.kind === "malformed-row"))
const trackingRows = malformedRows.filter((issue) => issue.classification === "tracking")
const extraPipeRows = malformedRows.filter((issue) => issue.classification === "deliverable-extra-pipes")
const shortRows = malformedRows.filter((issue) => issue.classification === "deliverable-short")
const missingPlanMd = scanned.flatMap((report) => report.issues.filter((issue) => issue.kind === "missing-plan-md"))
const staleCandidates = scanned.flatMap((report) => report.issues.filter((issue) => issue.kind === "stale-candidate"))
const rowsMoved = reports.flatMap((report) => report.actions?.rowsMoved ?? [])
const pointersCreated = reports.filter((report) => report.actions?.planPointerCreated).length
const cellsSynced = reports.flatMap((report) => report.actions?.synced ?? [])
const candidatesSkipped = reports.flatMap((report) => report.actions?.skipped ?? [])
const skippedDirs = reports.filter((report) => report.skipped !== undefined)

const totals = {
  plans: scanned.length,
  skipped: skippedDirs.length,
  malformedRows: malformedRows.length,
  malformedTracking: trackingRows.length,
  malformedDeliverableExtraPipes: extraPipeRows.length,
  malformedDeliverableShort: shortRows.length,
  missingPlanMd: missingPlanMd.length,
  staleCandidates: staleCandidates.length,
  rowsMoved: rowsMoved.length,
  pointersCreated,
  cellsSynced: cellsSynced.length,
  candidatesSkipped: candidatesSkipped.length,
}

const issuesFound = malformedRows.length + missingPlanMd.length + staleCandidates.length
// A dry-run gates CI (exit 1 on issues); a fix that ran reports success (exit 0).
const exitCode = !fix && !updateStatus && issuesFound > 0 ? 1 : 0

/* -------------------------------------------------------------------------- */
/* Output                                                                      */
/* -------------------------------------------------------------------------- */

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

function describeIssue(issue: HygieneIssue): string {
  switch (issue.kind) {
    case "malformed-row": {
      const movable = issue.classification === "tracking" ? "movable" : "report-only"
      return (
        `malformed-row [${issue.classification} · ${movable}] «${clip(issue.row, 70)}» — ` +
        `${issue.cells} cells vs header ${issue.headerCells} · ${issue.diagnosis}`
      )
    }
    case "missing-plan-md":
      return "missing-plan-md — no PLAN.md"
    case "stale-candidate":
      return issue.evidence === null
        ? `stale-candidate ${issue.taskId} [${issue.status}] — no proposal (${issue.reason})`
        : `stale-candidate ${issue.taskId} [${issue.status}] — evidence proposed: «${clip(issue.evidence, 100)}»`
  }
}

function describeActions(actions: PlanActions): string {
  const parts: string[] = []
  if (actions.rowsMoved.length > 0) parts.push(`${actions.rowsMoved.length} row(s) moved to log`)
  if (actions.rowsReported.length > 0) parts.push(`${actions.rowsReported.length} deliverable row(s) reported (not moved)`)
  if (actions.planPointerCreated) parts.push("PLAN.md pointer created")
  if (actions.synced.length > 0) parts.push(`${actions.synced.length} cell(s) synced`)
  if (actions.skipped.length > 0) parts.push(`${actions.skipped.length} candidate(s) left untouched`)
  if (actions.backup !== undefined) parts.push(`backup: ${actions.backup}`)
  if (parts.length === 0) parts.push("nothing to do — already clean")
  return parts.join(" · ")
}

if (json) {
  console.log(
    JSON.stringify(
      {
        root,
        mode,
        generatedAt: new Date().toISOString(),
        plans: reports.map((report) => ({
          slug: report.slug,
          ...(report.skipped !== undefined ? { skipped: report.skipped } : {}),
          issues: report.issues,
          ...(report.actions !== undefined ? { actions: report.actions } : {}),
        })),
        totals,
        exitCode,
      },
      null,
      2,
    ),
  )
} else {
  console.log(`plan hygiene — root: ${root} · mode: ${mode} · ${selected.length} directories`)
  for (const report of reports) {
    console.log("")
    if (report.skipped !== undefined) {
      console.log(`skipped ${report.slug}: ${report.skipped}`)
      continue
    }
    console.log(`■ ${report.slug}`)
    for (const issue of report.issues) console.log(`  · ${describeIssue(issue)}`)
    if (report.issues.length === 0) console.log("  · clean")
    console.log(`  actions: ${report.actions !== undefined ? describeActions(report.actions) : "none (dry-run — nothing written)"}`)
  }
  console.log("")
  console.log(
    `summary: ${totals.plans} plan(s) · ${totals.skipped} skipped · ` +
      `malformed rows: ${totals.malformedTracking} tracking (movable) · ` +
      `${totals.malformedDeliverableExtraPipes} deliverable extra-pipes (report-only) · ` +
      `${totals.malformedDeliverableShort} deliverable short (report-only) · ` +
      `${totals.missingPlanMd} missing PLAN.md · ${totals.staleCandidates} stale candidates · ` +
      `${totals.rowsMoved} row(s) moved · ${totals.pointersCreated} pointer(s) created · ${totals.cellsSynced} cell(s) synced`,
  )
  console.log(`exit: ${exitCode} (${exitCode === 1 ? "dry-run found issues" : fix || updateStatus ? "fix ran" : "clean"})`)
}

process.exit(exitCode)
