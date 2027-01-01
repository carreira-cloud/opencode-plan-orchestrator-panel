/**
 * Plan hygiene: keeps `.orchestration/<slug>/state.md` honest.
 *
 * Three diseases were found across the plan corpus (survey of 2027-01-01):
 *
 * 1. **Malformed backlog rows** — rows written during execution whose cell
 *    count differs from the `## Delivery backlog` header. They come in two
 *    shapes and only one is safe to move:
 *    - **tracking rows** (not deliverable-shaped, e.g. `PR #86`): append-only
 *      PR-tracking noise. Hygiene moves the row's FULL raw text into an
 *      appended log entry and deletes it from the table — lossless, recoverable
 *      through git history. Precedent: newsletter-onda2's «consolidação 16→10
 *      linhas».
 *    - **deliverable-shaped rows** (first cell matches `D\d+`): a REAL
 *      deliverable the panel counts. Moving one would make it vanish from the
 *      deliverable denominator, so hygiene NEVER moves these — it only reports
 *      them. Extra pipes (status resolves from the last cell, the deliverable
 *      still counts once) and short rows (the panel gives status `other`) are
 *      cosmetic / realignment issues fixed by hand, not by deletion.
 * 2. **Missing `PLAN.md`** — most plan directories keep the plan document
 *    outside the workspace. Hygiene generates a minimal pointer when the file
 *    is absent, and never overwrites one that exists.
 * 3. **Stale status cells** — a plan can be certified (`LAB-CERTIFICATION.md`)
 *    while its backlog still says pending/in_progress. This is judgement work:
 *    detection only proposes a sync backed by log evidence, and only when
 *    exactly one distinct log entry mentions the deliverable with an approval
 *    keyword. Everything else is reported untouched — the tool never guesses.
 *
 * The pure functions work on markdown text so they are testable without a
 * filesystem; `applyHygieneFix` is the in-process entry point shared by the CLI
 * (`bin/hygiene.ts`) and the TUI keybinding (`h` in the plan panel).
 */

import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { normalizeStatus, parseState, TASK_STATUSES, type TaskStatus } from "./state.ts"

/* -------------------------------------------------------------------------- */
/* Issue model                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * What hygiene may do with a malformed backlog row:
 * - `tracking` — not deliverable-shaped (PR rows etc.): moved to the log.
 * - `deliverable-extra-pipes` — deliverable-shaped, more cells than the header:
 *   report-only; the panel resolves the status from the LAST cell, so the row
 *   still counts as exactly one deliverable.
 * - `deliverable-short` — deliverable-shaped, fewer cells than the header:
 *   report-only; the panel gives the row no status (`other`).
 */
export type MalformedRowClassification =
  | "tracking"
  | "deliverable-extra-pipes"
  | "deliverable-short"

export interface MalformedRowIssue {
  readonly kind: "malformed-row"
  readonly slug: string
  /** The row exactly as written in `state.md`, verbatim. */
  readonly row: string
  /** First cell with markup stripped — a display id, possibly prose ("PR #86 (webapp)"). */
  readonly taskId: string
  readonly cells: number
  readonly headerCells: number
  /** Whether the row is movable (tracking) or report-only (deliverable-shaped). */
  readonly classification: MalformedRowClassification
  /** What the panel does with this row and why it is (not) moved. */
  readonly diagnosis: string
  /** How to repair a report-only row, when a repair exists. */
  readonly hint: string
}

export interface MissingPlanMdIssue {
  readonly kind: "missing-plan-md"
  readonly slug: string
}

export interface StaleCandidateIssue {
  readonly kind: "stale-candidate"
  readonly slug: string
  readonly taskId: string
  readonly status: TaskStatus
  /** Status cell exactly as written, markup stripped. */
  readonly statusRaw: string
  /** Log-evidenced proposal text, or null with a reason when none is unambiguous. */
  readonly evidence: string | null
  readonly reason: string
}

export type HygieneIssue = MalformedRowIssue | MissingPlanMdIssue | StaleCandidateIssue

/** Everything `detectIssues` needs about one plan directory. */
export interface HygieneSource {
  readonly slug: string
  readonly stateText: string
  readonly planFileExists: boolean
  /** Contents of `LAB-CERTIFICATION.md`; `undefined` when the file is absent. */
  readonly certificationText?: string
}

/* -------------------------------------------------------------------------- */
/* Constants                                                                   */
/* -------------------------------------------------------------------------- */

/** Statuses that count as "not done" for stale-cell detection. */
const STALE_STATUSES: readonly TaskStatus[] = TASK_STATUSES.filter((status) => status !== "approved")

/** A log entry counts as evidence when it carries one of these keywords. */
const APPROVAL_KEYWORD = /\b(merged|approved|certified|resolvido|aprovad\w*)\b/i

/** Evidence proposals are capped so a status cell stays readable. */
const EVIDENCE_MAX_CHARS = 300

/** Plans without a `## Log` heading keep their chronological entries at the tail. */
const TAIL_LINES = 60

/* -------------------------------------------------------------------------- */
/* Markdown primitives                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Mirrors `state.ts`'s private `splitRow`/`isSeparator`/`stripMarkup` so cell
 * counting agrees with the parser byte-for-byte. Kept local on purpose: the
 * hygiene module must not change `state.ts`, and the parser does not export the
 * raw row text these repairs need.
 */
function splitRow(line: string): string[] {
  let text = line.trim()
  if (text.startsWith("|")) text = text.slice(1)
  if (text.endsWith("|")) text = text.slice(0, -1)
  return text.split("|").map((cell) => cell.trim())
}

function isSeparator(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s/g, "")))
}

function stripCell(value: string): string {
  return value
    .replace(/`/g, "")
    .replace(/\*\*/g, "")
    .replace(/^_(.*)_$/, "$1")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * Deliverable ids are `D` + digits. The `\b` keeps `D1` from being a prefix of
 * `D10` (the greedy `\d+` takes the whole number) while still tolerating an
 * em-dash/annotation trailing the id in the same cell — `D2 — **APPROVED** …`
 * is still deliverable-shaped.
 */
const DELIVERABLE_ID = /^D\d+\b/i

/** Classifies a malformed row: only non-deliverable-shaped rows may move to the log. */
function classifyMalformedRow(cells: readonly string[], headerCells: number): MalformedRowClassification {
  if (!DELIVERABLE_ID.test(stripCell(cells[0] ?? ""))) return "tracking"
  return cells.length > headerCells ? "deliverable-extra-pipes" : "deliverable-short"
}

/**
 * The diagnosis and repair hint carried by every malformed row issue. Tracking
 * rows are movable; deliverable-shaped rows are report-only — moving them would
 * delete a real deliverable from the panel's count.
 */
function malformedGuidance(
  classification: MalformedRowClassification,
  cells: readonly string[],
  headerCells: number,
): { diagnosis: string; hint: string } {
  switch (classification) {
    case "tracking":
      return {
        diagnosis: "tracking row (not deliverable-shaped) — safe to move to the log losslessly",
        hint: "--fix moves the row's full raw text into an appended log entry",
      }
    case "deliverable-extra-pipes":
      return {
        diagnosis:
          "deliverable-shaped with extra pipes — the panel resolves status from the LAST cell, so the deliverable still counts exactly once; cosmetic markdown issue (unescaped `|` inside a cell)",
        hint: "replace interior `|` with `·` to repair — the panel's splitRow splits on every pipe regardless of escaping, so a backslash escape does not change parsing",
      }
    case "deliverable-short": {
      const last = stripCell(cells[cells.length - 1] ?? "")
      // A short row still ending in a status word means a MIDDLE column is
      // missing/merged — the status column itself survived. Report it so the
      // realignment has a starting point; otherwise just the counts.
      const statusHint =
        normalizeStatus(last) !== "other"
          ? `; the last cell «${last}» reads as a status, so a middle column is missing/merged rather than the status`
          : ""
      return {
        diagnosis:
          `deliverable-shaped but short — the panel gives the row status "other" (a row shorter than the header gets no status cell); ` +
          `manual realignment needed: ${cells.length} cells vs ${headerCells} header columns${statusHint}`,
        hint: "realign the row's cells to the header by hand — do not delete it",
      }
    }
  }
}

/** Cuts a document at `##`-level headings, mirroring `state.ts`'s `splitSections`. */
function rawSections(lines: readonly string[]): { heading: string; from: number; to: number }[] {
  const sections: { heading: string; from: number; to: number }[] = []
  let heading = ""
  let from = 0
  for (let i = 0; i < lines.length; i++) {
    const match = /^(#{1,6})\s+(.*?)\s*$/.exec(lines[i])
    if (match && match[1].length <= 2) {
      sections.push({ heading, from, to: i })
      heading = match[2]
      from = i + 1
    }
  }
  sections.push({ heading, from, to: lines.length })
  return sections
}

interface BacklogTable {
  readonly header: string[]
  /** `index` is the line index in the split document — repairs splice by index. */
  readonly rows: { readonly index: number; readonly text: string; readonly cells: string[] }[]
}

/**
 * Locates the delivery-backlog table the parser would pick: the backlog section
 * (exact heading first, then any heading containing "backlog"), and within it
 * the first table whose header names id+status — falling back to the first
 * table, exactly like `state.ts`'s `pickTable`.
 */
function findBacklogTable(markdown: string): BacklogTable | undefined {
  const lines = markdown.split(/\r?\n/)
  const sections = rawSections(lines)
  const exact = sections.find((section) => /^(delivery backlog|backlog|backlog de entrega)$/.test(section.heading.trim().toLowerCase()))
  const section = exact ?? sections.find((s) => s.heading.trim().toLowerCase().includes("backlog"))
  if (!section) return undefined

  const build = (block: number[]): BacklogTable | undefined => {
    if (block.length < 2) return undefined
    const rows = block
      .slice(2)
      .map((index) => ({ index, text: lines[index], cells: splitRow(lines[index]) }))
      .filter((row) => !isSeparator(row.cells) && row.cells.some((cell) => cell.length > 0))
    return { header: splitRow(lines[block[0]]), rows }
  }

  let fallback: BacklogTable | undefined
  let match: BacklogTable | undefined
  let block: number[] = []
  const flush = () => {
    const table = build(block)
    if (table) {
      fallback ??= table
      const header = table.header.map((cell) => stripCell(cell).toLowerCase())
      if (!match && ["id", "status"].every((column) => header.some((cell) => cell.includes(column)))) match = table
    }
    block = []
  }
  for (let i = section.from; i < section.to; i++) {
    if (lines[i].trim().startsWith("|")) block.push(i)
    else flush()
  }
  flush()
  return match ?? fallback
}

/**
 * Log entries of a plan: bullets under a heading starting with "log"
 * (`## Log`, `## Log cronológico`), or — for plans whose chronological log has
 * no such heading — the bullets at the tail of the file, where every plan in
 * the corpus keeps its closing entries.
 */
function logEntries(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/)
  const log = rawSections(lines).find((section) => section.heading.trim().toLowerCase().startsWith("log"))
  const zone = log ? lines.slice(log.from, log.to) : lines.slice(Math.max(0, lines.length - TAIL_LINES))
  return zone
    .filter((line) => /^\s*[-*]\s+/.test(line))
    .map((line) => line.replace(/^\s*[-*]\s+/, "").trim())
    .filter((text) => text.length > 0)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Proposes evidence for a stale status cell: the single distinct log entry that
 * mentions the deliverable id (word-boundary, so `D1` never matches `D10`) and
 * carries an approval keyword. Ambiguity is a reason to propose nothing —
 * syncing a wrong status is worse than a stale one.
 */
function proposeEvidence(taskId: string, entries: readonly string[]): { text: string | null; reason: string } {
  const id = taskId.trim()
  if (!id) return { text: null, reason: "deliverable id is empty" }
  const pattern = new RegExp(`\\b${escapeRegExp(id)}\\b`, "i")
  const distinct = Array.from(
    new Set(entries.filter((entry) => pattern.test(entry) && APPROVAL_KEYWORD.test(entry))),
  )
  if (distinct.length === 0) {
    return { text: null, reason: "no log entry mentions the deliverable with an approval keyword" }
  }
  if (distinct.length > 1) {
    return {
      text: null,
      reason: `ambiguous evidence: ${distinct.length} distinct log entries mention it with an approval keyword`,
    }
  }
  const text = distinct[0]
  return {
    text: text.length > EVIDENCE_MAX_CHARS ? `${text.slice(0, EVIDENCE_MAX_CHARS - 1)}…` : text,
    reason: "single distinct log entry with an approval keyword",
  }
}

/* -------------------------------------------------------------------------- */
/* Detection                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The three hygiene issues of one plan, in report order: malformed rows (table
 * order), the missing pointer, then stale candidates (backlog order). Pure: it
 * reads the source it is given and never touches the filesystem.
 */
export function detectIssues(source: HygieneSource): HygieneIssue[] {
  const issues: HygieneIssue[] = []

  const table = findBacklogTable(source.stateText)
  if (table) {
    for (const row of table.rows) {
      if (row.cells.length === table.header.length) continue
      const classification = classifyMalformedRow(row.cells, table.header.length)
      const guidance = malformedGuidance(classification, row.cells, table.header.length)
      issues.push({
        kind: "malformed-row",
        slug: source.slug,
        row: row.text,
        taskId: stripCell(row.cells[0] ?? ""),
        cells: row.cells.length,
        headerCells: table.header.length,
        classification,
        diagnosis: guidance.diagnosis,
        hint: guidance.hint,
      })
    }
  }

  if (!source.planFileExists) issues.push({ kind: "missing-plan-md", slug: source.slug })

  // The certification file is the record; its absence (or a "not certified"
  // verdict) means nothing is stale yet.
  const certified =
    source.certificationText !== undefined && !/\bnot\s+certified\b/i.test(source.certificationText)
  if (certified) {
    const entries = logEntries(source.stateText)
    for (const task of parseState(source.stateText).tasks) {
      if (!STALE_STATUSES.includes(task.status)) continue
      const evidence = proposeEvidence(task.id, entries)
      issues.push({
        kind: "stale-candidate",
        slug: source.slug,
        taskId: task.id,
        status: task.status,
        statusRaw: task.statusRaw,
        evidence: evidence.text,
        reason: evidence.reason,
      })
    }
  }

  return issues
}

/* -------------------------------------------------------------------------- */
/* Repairs (pure)                                                              */
/* -------------------------------------------------------------------------- */

export interface MalformedRowFix {
  readonly text: string
  /** Full raw row text moved out of the table (tracking rows only), in table order. */
  readonly moved: string[]
  /** Full raw row text of deliverable-shaped malformed rows — reported, never moved. */
  readonly reported: string[]
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

/**
 * Splits the document into lines the way the repairs splice it, remembering the
 * file's newline convention.
 */
function splitForRepair(stateText: string): { lines: string[]; newline: string } {
  const newline = stateText.includes("\r\n") ? "\r\n" : "\n"
  const lines = stateText.split(/\r?\n/)
  // A trailing newline produces a phantom empty last element; drop it — the
  // separator is restored by withAppendedEntries when entries are appended.
  if (stateText.endsWith(newline) && lines[lines.length - 1] === "") lines.pop()
  return { lines, newline }
}

/** Rejoins the body and appends log entries at the end of the file. */
function withAppendedEntries(lines: string[], newline: string, entries: string[]): string {
  let text = lines.join(newline)
  // Separate the body from the appended block: splitForRepair dropped a
  // trailing newline into nothing, and a file that never ended with one must
  // not glue the first entry onto its last line. The appended block itself
  // always ends with a newline.
  if (!text.endsWith(newline)) text += newline
  return text + entries.join(newline) + newline
}

/**
 * Moves every TRACKING malformed backlog row into the log, losslessly: one
 * appended log entry per row carrying the row's FULL raw text verbatim, then the
 * row is deleted from the table. Deliverable-shaped rows are never moved — they
 * are returned in `reported` so the caller can surface them; deleting one would
 * drop a real deliverable from the panel's count. Valid rows are untouched —
 * every other byte of the file is preserved, including the newline convention.
 */
export function fixMalformedRows(stateText: string, options: { date?: string } = {}): MalformedRowFix {
  const table = findBacklogTable(stateText)
  if (!table) return { text: stateText, moved: [], reported: [] }
  const malformed = table.rows.filter((row) => row.cells.length !== table.header.length)
  if (malformed.length === 0) return { text: stateText, moved: [], reported: [] }

  const isTracking = (row: { cells: string[] }) =>
    classifyMalformedRow(row.cells, table.header.length) === "tracking"
  const movable = malformed.filter(isTracking)
  const reported = malformed.filter((row) => !isTracking(row)).map((row) => row.text)
  if (movable.length === 0) return { text: stateText, moved: [], reported }

  const { lines, newline } = splitForRepair(stateText)
  const removed = new Set(movable.map((row) => row.index))
  const kept = lines.filter((_, index) => !removed.has(index))
  const moved = movable.map((row) => row.text)

  const date = options.date ?? today()
  const entries = movable.map(
    (row) =>
      `- ${date}: **HIGIENE backlog — consolidação** | movida linha malformada «${stripCell(
        row.cells[0] ?? "",
      )}» (${row.cells.length} células vs header ${table.header.length}): ${row.text}`,
  )

  return { text: withAppendedEntries(kept, newline, entries), moved, reported }
}

/**
 * The minimal `PLAN.md` pointer for a plan whose real document lives outside
 * the workspace: what it is, where the canonical plan ref is recorded, links to
 * the ledger and the certification file, and a provenance footer.
 */
export function buildPlanPointer(options: {
  slug: string
  /** The `- **Plan ref:**` value from `state.md`, when the ledger records one. */
  planRef?: string
  certificationExists: boolean
  date?: string
}): string {
  const date = options.date ?? today()
  const lines = [
    `# Plan — ${options.slug}`,
    "",
    "Ponteiro gerado automaticamente — o plano canónico vive no ledger [`state.md`](state.md) (linha `- **Plan ref:**`).",
    "",
    `- **Plan ref:** ${options.planRef ?? "não registado no state.md"}`,
    "- Ledger: [state.md](state.md)",
    ...(options.certificationExists ? ["- Certificação: [LAB-CERTIFICATION.md](LAB-CERTIFICATION.md)"] : []),
    "",
    `Generated by plan-orchestrator-panel hygiene on ${date}. Edit state.md, not this file.`,
    "",
  ]
  return lines.join("\n")
}

export interface SyncedCell {
  readonly taskId: string
  /** Old status cell text — trimmed cell content as splitRow sees it (markup and backticks kept). */
  readonly old: string
  readonly next: string
}

export interface SkippedCell {
  readonly taskId: string
  readonly reason: string
}

export interface StaleSyncResult {
  readonly text: string
  readonly synced: SyncedCell[]
  /** Candidates left untouched — no unambiguous evidence, or nothing to splice. */
  readonly skipped: SkippedCell[]
}

/**
 * Applies the stale-cell syncs detection proposed: only candidates with a
 * non-null evidence proposal are written. The old cell text — splitRow-trimmed
 * — is preserved in an appended log entry, so every sync is reversible by
 * hand. Candidates without unambiguous evidence are left untouched and
 * reported.
 */
export function syncStaleCells(
  stateText: string,
  candidates: readonly StaleCandidateIssue[],
  options: { date?: string } = {},
): StaleSyncResult {
  const date = options.date ?? today()
  const synced: SyncedCell[] = []
  const skipped: SkippedCell[] = []
  const actionable = new Map<string, StaleCandidateIssue>()
  for (const candidate of candidates) {
    if (candidate.evidence === null) skipped.push({ taskId: candidate.taskId, reason: candidate.reason })
    else actionable.set(candidate.taskId, candidate)
  }
  if (actionable.size === 0) return { text: stateText, synced, skipped }

  const table = findBacklogTable(stateText)
  if (!table) {
    for (const candidate of actionable.values()) skipped.push({ taskId: candidate.taskId, reason: "no backlog table found" })
    return { text: stateText, synced, skipped }
  }
  const statusAt = table.header
    .map((cell) => stripCell(cell).toLowerCase())
    .findIndex((cell) => cell.includes("status"))
  if (statusAt < 0) {
    for (const candidate of actionable.values()) {
      skipped.push({ taskId: candidate.taskId, reason: "backlog header has no status column" })
    }
    return { text: stateText, synced, skipped }
  }

  const { lines, newline } = splitForRepair(stateText)
  const entries: string[] = []
  for (const row of table.rows) {
    const candidate = actionable.get(stripCell(row.cells[0] ?? ""))
    if (!candidate) continue
    actionable.delete(candidate.taskId)
    if (row.cells.length !== table.header.length) {
      // Structural hygiene owns malformed rows; never splice a status into one.
      skipped.push({ taskId: candidate.taskId, reason: "row is malformed — structural hygiene must run first" })
      continue
    }
    const cells = [...row.cells]
    const old = cells[statusAt] ?? ""
    const next = `${candidate.evidence} · célula sincronizada ${date} (higiene automática, evidência: log)`
    // `state.ts`'s splitRow splits on every pipe regardless of escaping, so a
    // pipe inside the evidence would re-malform the row: substitute a middot.
    cells[statusAt] = next.replaceAll("|", "·")
    const trimmed = row.text.trim()
    const leading = trimmed.startsWith("|") ? "| " : ""
    const trailing = trimmed.endsWith("|") ? " |" : ""
    lines[row.index] = `${leading}${cells.join(" | ")}${trailing}`
    entries.push(
      `- ${date}: **SYNC células de estado (higiene automática)** | ${candidate.taskId}: «${old}» → «${next}»`,
    )
    synced.push({ taskId: candidate.taskId, old, next })
  }
  // Actionable candidates whose row never appeared: report, never guess.
  for (const candidate of actionable.values()) {
    skipped.push({ taskId: candidate.taskId, reason: "row not found in the backlog table" })
  }

  if (synced.length === 0) return { text: stateText, synced, skipped }
  return { text: withAppendedEntries(lines, newline, entries), synced, skipped }
}

/* -------------------------------------------------------------------------- */
/* Filesystem                                                                  */
/* -------------------------------------------------------------------------- */

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8")
  } catch {
    return undefined
  }
}

/** Reads one plan directory's hygiene inputs; `undefined` when there is no `state.md`. */
export async function readPlanSource(directory: string): Promise<HygieneSource | undefined> {
  const stateText = await readText(join(directory, "state.md"))
  if (stateText === undefined) return undefined
  return {
    slug: basename(directory),
    stateText,
    planFileExists: (await readText(join(directory, "PLAN.md"))) !== undefined,
    certificationText: await readText(join(directory, "LAB-CERTIFICATION.md")),
  }
}

/** Read-only detection over a plan directory: the dry-run's entry point. */
export async function detectIssuesInDirectory(directory: string): Promise<HygieneIssue[]> {
  const source = await readPlanSource(directory)
  return source ? detectIssues(source) : []
}

/** Where the repairs keep the `state.md` they replace (XDG state, never the repo). */
export function hygieneBackupRoot(): string {
  return join(homedir(), ".local", "state", "opencode", "plan-orchestrator-panel", "hygiene-backups")
}

/** One timestamp per run groups every plan of a run into one backup directory. */
export function backupTimestamp(date: Date = new Date()): string {
  return date.toISOString().slice(0, 19).replace(/:/g, "-")
}

/** Copies `state.md` out of the way before any write, and returns the backup path. */
export async function backupStateFile(directory: string, timestamp: string, backupRoot?: string): Promise<string> {
  const root = backupRoot ?? hygieneBackupRoot()
  const target = join(root, timestamp, `${basename(directory)}.md`)
  await mkdir(join(root, timestamp), { recursive: true })
  await copyFile(join(directory, "state.md"), target)
  return target
}
/**
 * Replaces `state.md` atomically: the new content lands in a temp file in the
 * SAME directory (`state.md.tmp.<pid>`), then `rename(2)` swaps it into
 * place. POSIX rename is atomic, so a reader never sees a half-written
 * ledger and a crash/SIGKILL mid-write cannot truncate the original — the
 * old file survives until the rename completes. Any failure removes the
 * temp file and rethrows; the pre-write backup stays the caller's job.
 */
async function writeStateAtomically(directory: string, text: string): Promise<void> {
  const target = join(directory, "state.md")
  const temp = `${target}.tmp.${process.pid}`
  try {
    await writeFile(temp, text, "utf8")
    await rename(temp, target)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

export interface HygieneFixResult {
  readonly slug: string
  readonly directory: string
  readonly stateFile: string
  /** Full raw row texts moved out of the backlog table (tracking rows only). */
  readonly rowsMoved: string[]
  /** Deliverable-shaped malformed rows — reported, never moved. */
  readonly rowsReported: string[]
  readonly planPointerCreated: boolean
  /** `state.md` backup path, present only when the file was replaced. */
  readonly backup?: string
  /** Stale candidates present after the structural fix (reported, not synced). */
  readonly staleCandidates: readonly StaleCandidateIssue[]
  /** Cells synced — only when the caller opted into `syncStale`. */
  readonly synced: readonly SyncedCell[]
  /** Candidates left untouched, with the reason. */
  readonly skipped: readonly SkippedCell[]
  readonly unchanged: boolean
}

/**
 * The in-process hygiene fix shared by the CLI and the TUI keybinding: TRACKING
 * malformed rows are moved to the log (deliverable-shaped rows are reported,
 * never moved) and a missing `PLAN.md` is replaced by a generated pointer.
 * `state.md` is backed up before its first write. Status sync is opt-in
 * (`syncStale`) because it is judgement work — the TUI never sets it, the CLI
 * only behind `--update-status`.
 */
export async function applyHygieneFix(
  directory: string,
  options: { date?: string; backupTimestamp?: string; backupRoot?: string; syncStale?: boolean } = {},
): Promise<HygieneFixResult> {
  const source = await readPlanSource(directory)
  if (!source) throw new Error(`${join(directory, "state.md")}: state.md is missing — nothing to do`)

  const issues = detectIssues(source)
  const date = options.date ?? today()
  const timestamp = options.backupTimestamp ?? backupTimestamp()

  const fixed = fixMalformedRows(source.stateText, { date })
  const pointerMissing = issues.some((issue) => issue.kind === "missing-plan-md")

  let stateText = fixed.text
  let backup: string | undefined
  let wrote = false

  if (fixed.text !== source.stateText) {
    backup = await backupStateFile(directory, timestamp, options.backupRoot)
    await writeStateAtomically(directory, fixed.text)
    wrote = true
  }

  let planPointerCreated = false
  if (pointerMissing) {
    const planRef = parseState(source.stateText).meta["plan ref"]
    await writeFile(
      join(directory, "PLAN.md"),
      buildPlanPointer({
        slug: source.slug,
        planRef,
        certificationExists: source.certificationText !== undefined,
        date,
      }),
      "utf8",
    )
    planPointerCreated = true
  }

  // Detection runs on the repaired text: moved rows are no longer candidates,
  // and the appended log entries are visible to the evidence search.
  const repaired = detectIssues({
    ...source,
    stateText,
    planFileExists: source.planFileExists || planPointerCreated,
  })
  const staleCandidates = repaired.filter((issue): issue is StaleCandidateIssue => issue.kind === "stale-candidate")

  const synced: SyncedCell[] = []
  const skipped: SkippedCell[] = []
  if (options.syncStale && staleCandidates.length > 0) {
    const sync = syncStaleCells(stateText, staleCandidates, { date })
    if (sync.synced.length > 0) {
      if (!backup) backup = await backupStateFile(directory, timestamp, options.backupRoot)
      await writeStateAtomically(directory, sync.text)
      wrote = true
    }
    synced.push(...sync.synced)
    skipped.push(...sync.skipped)
  } else {
    // Without the opt-in every candidate stays untouched; the ones without
    // evidence are reported with their reason, the rest via staleCandidates.
    for (const candidate of staleCandidates) {
      if (candidate.evidence === null) skipped.push({ taskId: candidate.taskId, reason: candidate.reason })
    }
  }

  return {
    slug: source.slug,
    directory,
    stateFile: join(directory, "state.md"),
    rowsMoved: fixed.moved,
    rowsReported: fixed.reported,
    planPointerCreated,
    backup,
    staleCandidates,
    synced,
    skipped,
    unchanged: !wrote && !planPointerCreated,
  }
}
