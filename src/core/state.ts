/**
 * Reads the on-disk plan state owned by the plan orchestrator.
 *
 * The orchestrator skill writes one directory per plan under `.orchestration/`:
 *
 * ```
 * .orchestration/<plan-slug>/
 * ├── PLAN.md      # the plan itself
 * ├── state.md     # live ledger, rewritten after every gate
 * └── evidence/    # gate artefacts
 * ```
 *
 * `state.md` is free-form Markdown, but its section and table shapes are fixed by
 * the skill's `references/state-and-gates.md` template, so this module parses
 * them heuristically and records every assumption it had to make in `warnings`.
 *
 * Both plugin parts (server `/metrics` and TUI panel) import this module so the
 * panel and the scrape can never disagree about what "approved" means.
 */

import { createHash } from "node:crypto"
import type { Dirent } from "node:fs"
import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"

export const ORCHESTRATION_DIRNAME = ".orchestration"

/** Canonical task states. Derived from the raw status cell, which stays available as `statusRaw`. */
export type TaskStatus = "pending" | "in_progress" | "approved" | "escalated" | "blocked" | "other"

export const TASK_STATUSES: readonly TaskStatus[] = [
  "pending",
  "in_progress",
  "approved",
  "escalated",
  "blocked",
  "other",
]

export interface PlanTask {
  /** Deliverable id from the backlog (`D1`, `D2`, …). */
  readonly id: string
  readonly goal: string
  readonly builder?: string
  /** Files or symbols the deliverable is allowed to touch. */
  readonly artefacts?: string
  /** Stack note from the backlog (`next`, `go (go.mod)`, …). */
  readonly stack?: string
  /** Acceptance criteria, joined with `; ` so a single deliverable stays one line-per-criterion. */
  readonly acceptanceCriteria?: string
  /** Commands that must pass for the deliverable to be accepted. */
  readonly verification?: string
  /** Deliverables this one waits for. */
  readonly deps?: string
  /** Skills the orchestrator selected for the builder. */
  readonly skills?: string
  readonly status: TaskStatus
  /** Status cell exactly as written in `state.md`, markup stripped. */
  readonly statusRaw: string
  /** False when the row had more or fewer cells than the header, so columns were guessed. */
  readonly aligned: boolean
}

export interface BudgetLine {
  readonly unit: string
  readonly cap: string
  readonly used: string
  readonly remaining: string
  /** Present only when the cell holds a literal number, so formulas like `6D+18` stay unparsed. */
  readonly capValue?: number
  readonly usedValue?: number
  readonly remainingValue?: number
}

/** What a round-ledger row is, derived from its free-text `round` cell. */
export type RoundKind = "build" | "gate" | "approve" | "review" | "other"

export interface PlanRound {
  /** Raw `###` heading text, kept for display. Never compared to a task id. */
  readonly deliverable: string
  /** Backlog id this row belongs to, resolved by prefix; undefined when unresolvable. */
  readonly deliverableId?: string
  readonly round: string
  readonly kind: RoundKind
  /** Present only for `kind === "review"` rows. */
  readonly reviewNumber?: number
  readonly model: string
  readonly verdict: string
  readonly openCritical?: number
  readonly openMajor?: number
  readonly closed?: number
  readonly new?: number
  readonly net?: number
  readonly commit?: string
}

export interface CommitRow {
  readonly sha: string
  readonly scope?: string
  readonly subject?: string
}

export interface FinalReviewRound {
  readonly round: string
  /** Perspective name -> verdict, e.g. `{ coherence: "APPROVED" }`. */
  readonly perspectives: Record<string, string>
  readonly openCritical?: number
  readonly openMajor?: number
}

export interface PlanSnapshot {
  readonly slug: string
  readonly directory: string
  readonly title: string
  readonly goal?: string
  readonly branch?: string
  readonly coordinator?: string
  readonly started?: string
  readonly planRef?: string
  /** Repository root the plan says it belongs to, used to scope git probes. */
  readonly repoRoot?: string
  readonly planFile?: string
  readonly stateFile?: string
  readonly tasks: readonly PlanTask[]
  readonly budget: readonly BudgetLine[]
  readonly rounds: readonly PlanRound[]
  /** Whether the ledger exposed the numeric review columns at all. */
  readonly roundColumns: "full" | "partial"
  readonly finalReview: readonly FinalReviewRound[]
  readonly invariants: readonly string[]
  /** Paths the ledger cites under `evidence/`, relative to the plan directory. */
  readonly evidenceRefs: readonly string[]
  /** Whether the plan directory actually holds an `evidence/` folder. */
  readonly hasEvidenceDir: boolean
  /** sha256 of `state.md`; history dedupes on it instead of on wall-clock time. */
  readonly contentHash?: string
  readonly commitRows: readonly CommitRow[]
  /** Deliverables plus anything else listed in the backlog table. */
  readonly deliverables: number
  readonly approved: number
  readonly roundsRecorded: number
  readonly finalReviewRounds: number
  /** `null` means "no commit table", which is not the same as zero commits. */
  readonly commits: number | null
  readonly escalations: readonly string[]
  /** `null` when the plan has no escalations section at all. */
  readonly escalationCount: number | null
  /** Which evidence sections exist, so rules can distinguish absent from empty. */
  readonly sections: {
    readonly ledger: boolean
    readonly budget: boolean
    readonly finalReview: boolean
    readonly invariants: boolean
    readonly escalations: boolean
    /** Whether the backlog exposed an acceptance-criteria column at all. */
    readonly acceptanceCriteria: boolean
    /** Whether a backlog table was found at all. */
    readonly backlog: boolean
  }
  /** Whether the ledger claims the plan was certified ("not certified" excluded). */
  readonly certified: boolean
  /** Modification time of `state.md` (or `PLAN.md` as a fallback), in epoch milliseconds. */
  readonly updatedAt: number
  readonly warnings: readonly string[]
}

/* -------------------------------------------------------------------------- */
/* Markdown primitives                                                        */
/* -------------------------------------------------------------------------- */

interface Section {
  readonly level: number
  readonly heading: string
  readonly lines: readonly string[]
}

interface Table {
  readonly header: readonly string[]
  readonly rows: readonly (readonly string[])[]
}

const HEADING = /^(#{1,6})\s+(.*?)\s*$/
const BULLET_META = /^[-*]\s+\*\*(.+?):?\*\*\s*:?\s*(.*)$/

/** Splits a pipe-delimited Markdown row, tolerating a missing leading or trailing pipe. */
function splitRow(line: string): string[] {
  let text = line.trim()
  if (text.startsWith("|")) text = text.slice(1)
  if (text.endsWith("|")) text = text.slice(0, -1)
  return text.split("|").map((cell) => cell.trim())
}

function isSeparator(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s/g, "")))
}

/**
 * Splits a document into `##`-delimited sections. Text before the first heading
 * gets level 0.
 *
 * Headings deeper than `##` are left inside their parent section on purpose: the
 * round ledger stores one `### <deliverable>` table per deliverable, so cutting
 * at `###` would separate every table from the section that owns it.
 */
function splitSections(markdown: string): Section[] {
  const sections: Section[] = []
  let current: { level: number; heading: string; lines: string[] } = { level: 0, heading: "", lines: [] }

  for (const line of markdown.split(/\r?\n/)) {
    const heading = HEADING.exec(line)
    if (heading && heading[1].length <= 2) {
      sections.push(current)
      current = { level: heading[1].length, heading: heading[2], lines: [] }
      continue
    }
    current.lines.push(line)
  }
  sections.push(current)
  return sections
}

/**
 * Extracts contiguous pipe tables from a section.
 *
 * The first line of a block is the header and the second is the separator. Rows
 * whose cell count differs from the header are still returned: `state.md` cells
 * sometimes contain an unescaped `|` (a shell pipeline inside a verification
 * command), which inflates the count.
 */
function parseTables(lines: readonly string[]): Table[] {
  const tables: Table[] = []
  let block: string[] = []

  const flush = () => {
    if (block.length >= 2) {
      const header = splitRow(block[0])
      const rows = block
        .slice(2)
        .map(splitRow)
        .filter((cells) => !isSeparator(cells) && cells.some((cell) => cell.length > 0))
      tables.push({ header, rows })
    }
    block = []
  }

  for (const line of lines) {
    if (line.trim().startsWith("|")) block.push(line)
    else flush()
  }
  flush()
  return tables
}

function findSection(sections: readonly Section[], ...names: readonly RegExp[]): Section | undefined {
  return sections.find((section) => {
    const heading = section.heading.trim().toLowerCase()
    return names.some((name) => name.test(heading))
  })
}

/**
 * Picks the table whose header mentions every required column.
 *
 * A section can hold more than one table (a backlog with a trailing PR summary,
 * a budget followed by a calibration note), so taking the first table blindly
 * attributes the wrong rows to the wrong concept.
 */
function pickTable(lines: readonly string[], required: readonly string[]): Table | undefined {
  const tables = parseTables(lines)
  return (
    tables.find((table) => {
      const header = table.header.map((cell) => stripMarkup(cell).toLowerCase())
      return required.every((column) => header.some((cell) => cell.includes(column)))
    }) ?? tables[0]
  )
}

/** Strips Markdown emphasis so status comparisons and Prometheus labels stay clean. */
/**
 * Like `pickTable`, but with no fallback: the header must name every required
 * column. Used where a wrong table would be worse than no table — an evidence
 * table read as a round ledger invents rounds that never happened.
 */
function strictTable(lines: readonly string[], required: readonly string[]): Table | undefined {
  return parseTables(lines).find((table) => {
    const header = table.header.map((cell) => stripMarkup(cell).toLowerCase())
    return required.every((column) => header.some((cell) => cell.includes(column)))
  })
}

/** Index of a header cell: exact match wins, then substring. */
function headerIndex(header: readonly string[], ...names: readonly string[]): number {
  const cells = header.map((cell) => stripMarkup(cell).toLowerCase())
  for (const name of names) {
    const exact = cells.indexOf(name)
    if (exact >= 0) return exact
  }
  for (const name of names) {
    const partial = cells.findIndex((cell) => cell.includes(name))
    if (partial >= 0) return partial
  }
  return -1
}

/** Reads a numeric cell, tolerating a missing column (`-1`) and placeholders. */
function numericCell(cells: readonly string[], index: number): number | undefined {
  if (index < 0) return undefined
  return numeric(cells[index] ?? "")
}

function stripMarkup(value: string): string {
  return value
    .replace(/`/g, "")
    .replace(/\*\*/g, "")
    .replace(/^_(.*)_$/, "$1")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * Maps a free-text status cell to a canonical state.
 *
 * Order matters: a cell like `ESCALATED after 2 rounds` must not match the
 * approved pattern, and `APPROVED (r1, 0 C/0 M)` must.
 */
export function normalizeStatus(raw: string): TaskStatus {
  const value = stripMarkup(raw).toLowerCase()
  if (!value || /^[—–-]+$/.test(value)) return "other"
  if (/\bescalat/.test(value)) return "escalated"
  if (/\b(block|blocked|gated|bloquead)/.test(value)) return "blocked"
  if (
    /\b(approved|aprovad[oa]|certified|certificad[oa]|done|complete|completed|complet[oa]|conclu[ií]d[oa]|closed|fechad[oa]|merged|built|shipped)\b/.test(
      value,
    )
  ) {
    return "approved"
  }
  if (
    /\b(in[- ]?progress|in[- ]?review|building|reviewing|running|active|wip|started|em curso|em andamento|a decorrer)\b/.test(
      value,
    )
  ) {
    return "in_progress"
  }
  if (/\b(pending|pendente|not[- ]started|todo|queued|open|por fazer|aberto)\b/.test(value)) return "pending"
  return "other"
}

/**
 * Extracts a single commit hash from a free-text cell.
 *
 * Cells look like a bare hash but also "branch feat/x @ abc1234"; stripping
 * non-hex characters would concatenate every fragment into a hash that never
 * existed, so only a clean, unambiguous match is accepted.
 */
export function extractSha(value: string | undefined): string | undefined {
  if (!value) return undefined
  const matches = value.match(/\b[0-9a-f]{7,40}\b/gi) ?? []
  const distinct = Array.from(new Set(matches.map((match) => match.toLowerCase())))
  return distinct.length === 1 ? distinct[0] : undefined
}

/**
 * Extracts the first absolute path from a free-text repo-root bullet.
 *
 * Real ledgers write "/repo/a (D1) e /repo/b (D2, submodule)"; only the first path
 * is used, because a git probe against prose cannot answer anything.
 */
export function repoRootPath(value: string | undefined): string | undefined {
  if (!value) return undefined
  const match = /(\/[^\s(),;]+)/.exec(value)
  return match ? match[1] : undefined
}

/** Parses a literal number out of a budget cell, refusing formulas such as `6D+18`. */
function numeric(value: string): number | undefined {
  const text = stripMarkup(value)
  if (!text || /[+D]/.test(text.replace(/^\d/, ""))) return undefined
  const match = /^-?\d+(?:\.\d+)?/.exec(text)
  return match ? Number(match[0]) : undefined
}

/* -------------------------------------------------------------------------- */
/* state.md                                                                   */
/* -------------------------------------------------------------------------- */

interface ParsedState {
  readonly title?: string
  readonly meta: Record<string, string>
  readonly tasks: PlanTask[]
  readonly budget: BudgetLine[]
  readonly rounds: PlanRound[]
  readonly roundColumns: "full" | "partial"
  readonly finalReview: FinalReviewRound[]
  readonly invariants: string[]
  readonly evidenceRefs: string[]
  readonly commitRows: CommitRow[] | null
  readonly escalations: string[]
  readonly escalationCount: number | null
  readonly certified: boolean
  readonly sections: {
    readonly ledger: boolean
    readonly budget: boolean
    readonly finalReview: boolean
    readonly invariants: boolean
    readonly escalations: boolean
    readonly acceptanceCriteria: boolean
    /** Whether a `## Delivery backlog` (or `## Backlog`) table was found. */
    readonly backlog: boolean
  }
  readonly warnings: string[]
}

function parseBacklogTable(section: Section, warnings: string[]): PlanTask[] | undefined {
  const table = pickTable(section.lines, ["id", "status"])
  if (!table) return undefined

  const header = table.header.map((cell) => stripMarkup(cell).toLowerCase())
  /** Index of the first header cell containing any of the given fragments, or -1. `=x` means exact. */
  const at = (...names: string[]) => {
    for (const name of names) {
      const index = header.findIndex((cell) =>
        name.startsWith("=") ? cell === name.slice(1) : cell.includes(name),
      )
      if (index >= 0) return index
    }
    return -1
  }

  const statusAt = at("status")
  const goalAt = at("goal", "objectivo", "objetivo")
  const builderAt = at("builder")
  const artefactsAt = at("artefact", "artifact")
  const stackAt = at("stack")
  const acceptanceAt = at("acceptance", "aceitaç", "aceitac", "critério", "criterio", "=ac")
  const verificationAt = at("verification", "verificaç", "verificac")
  const depsAt = at("deps", "depend")
  const skillsAt = at("skills")

  return table.rows.map((cells) => {
    const aligned = cells.length === table.header.length
    const statusCell = resolveStatusCell(cells, table.header, statusAt)
    const id = stripMarkup(cells[0] ?? "")
    const goal = stripMarkup(cells[goalAt >= 0 ? goalAt : 1] ?? "")

    // Optional columns are only trusted when the row lines up with the header;
    // a shifted row would attribute one column's text to another.
    const pick = (index: number): string | undefined => {
      if (!aligned || index < 0) return undefined
      const value = stripMarkup(cells[index] ?? "")
      return value.length > 0 ? value : undefined
    }

    if (!aligned) warnings.push(`backlog row "${id || "?"}" has ${cells.length} cells, header has ${table.header.length}`)
    if (statusAt < 0) warnings.push("delivery backlog has no status column; using the last cell")
    if (goalAt < 0) warnings.push("delivery backlog has no goal column; using the second cell")

    return {
      id,
      goal,
      builder: pick(builderAt),
      artefacts: pick(artefactsAt),
      stack: pick(stackAt),
      acceptanceCriteria: pick(acceptanceAt),
      verification: pick(verificationAt),
      deps: pick(depsAt),
      skills: pick(skillsAt),
      status: normalizeStatus(statusCell),
      statusRaw: stripMarkup(statusCell),
      aligned,
    }
  })
}

/**
 * Locates the status cell in a row whose width does not match the header.
 *
 * `state.md` cells embed shell pipelines, so a row can carry one `|` more than
 * the header: there the extra pipe sits in an earlier cell and the status is
 * still last.
 *
 * A short row is **not** scanned for prose that merely mentions a state. Doing so
 * once turned "merged step, explicit copy, …" in a goal cell into `approved` and
 * produced a violation out of an empty status (`niposom-ux-fixes`, U5). A short
 * row now has no status; the verdict recorded for that deliverable elsewhere in
 * the document is the only fallback, and it is real evidence.
 */
function resolveStatusCell(cells: readonly string[], header: readonly string[], statusAt: number): string {
  if (cells.length === header.length && statusAt >= 0) return cells[statusAt] ?? ""
  if (cells.length > header.length) return cells[cells.length - 1] ?? ""
  return ""
}

/**
 * Reads a bullet-list backlog (`### D1 — goal` plus `- **Status**: …` bullets).
 *
 * Some plans, especially small ones, never build the backlog table. Their
 * deliverables are still real, so they are read from the headings and their
 * verdicts recovered from whichever ledger table records one.
 */
/**
 * Cuts a value where another inline `**Field**:` starts.
 *
 * Some ledgers pack two fields into one bullet
 * (`- **Dependências**: nenhuma. **Skills**: nenhuma obrigatória`), so the
 * trailing field must not be attributed to the leading one.
 */
function cutInlineField(value: string): string {
  const next = /\*\*[^*]{1,40}\*\*:/.exec(value)
  return next ? value.slice(0, next.index) : value
}

/** Finds a field written inline inside a bullet (`… **Skills**: x`) rather than as its own bullet. */
function inlineField(block: readonly string[], keys: readonly string[]): string | undefined {
  for (const line of block) {
    for (const match of line.matchAll(/\*\*([^*]{1,40})\*\*:\s*([^*][^*]*?)(?=\s*\*\*|$)/g)) {
      const key = match[1].trim().toLowerCase()
      const wanted = keys.some((candidate) =>
        candidate.startsWith("=") ? key === candidate.slice(1) : key.includes(candidate),
      )
      if (!wanted) continue
      const value = stripMarkup(match[2])
      if (value.length > 0) return value
    }
  }
  return undefined
}

/**
 * Reads a `- **Key**: value` bullet together with the indented lines beneath it.
 *
 * Bullet-list plans write acceptance criteria as a numbered list under the
 * `Critérios de aceitação` bullet, so the continuation lines are part of the
 * value; they are joined with `; ` to stay renderable on one wrapped block.
 */
function bulletBlock(block: readonly string[], keys: readonly string[]): string | undefined {
  for (let index = 0; index < block.length; index++) {
    const line = block[index]
    const match = BULLET_META.exec(line.trim())
    if (!match) continue

    const key = match[1].trim().toLowerCase()
    // `=name` matches the key exactly; plain names match as a fragment. Needed
    // because a short name like "ac" also appears inside "stack".
    const wanted = keys.some((candidate) =>
      candidate.startsWith("=") ? key === candidate.slice(1) : key.includes(candidate),
    )
    if (!wanted) continue

    const indent = line.length - line.trimStart().length
    const parts = [cutInlineField(match[2])]

    for (let cursor = index + 1; cursor < block.length; cursor++) {
      const next = block[cursor]
      if (next.trim().length === 0) break
      // A bullet at the same or lower indentation starts a new field.
      if (next.length - next.trimStart().length <= indent) break
      parts.push(next.trim().replace(/^[-*]\s+/, "").replace(/^\d+[.)]\s+/, ""))
    }

    const value = parts
      .map((part) => stripMarkup(part))
      .filter((part) => part.length > 0)
      .join("; ")
    if (value.length > 0) return value
  }
  return inlineField(block, keys)
}

function parseBacklogHeadings(section: Section, verdicts: Map<string, string>): PlanTask[] {
  const tasks: PlanTask[] = []
  const lines = section.lines

  for (let index = 0; index < lines.length; index++) {
    const heading = /^#{3,6}\s+(D\d+)\s*[—–-]\s*(.*)$/i.exec(lines[index].trim())
    if (!heading) continue

    // Collect the bullets that belong to this deliverable, up to the next heading.
    const block: string[] = []
    for (let cursor = index + 1; cursor < lines.length; cursor++) {
      if (/^#{1,6}\s/.test(lines[cursor].trim())) break
      block.push(lines[cursor])
    }

    const id = heading[1].toUpperCase()
    const stored = bulletBlock(block, ["status", "estado", "verdict", "veredicto"]) ?? verdicts.get(id) ?? ""

    tasks.push({
      id,
      goal: stripMarkup(heading[2]),
      artefacts: bulletBlock(block, ["artefact", "artifact"]),
      stack: bulletBlock(block, ["stack"]),
      acceptanceCriteria: bulletBlock(block, ["critério", "criterio", "aceitaç", "aceitac", "=ac"]),
      verification: bulletBlock(block, ["verificaç", "verificac", "verification"]),
      deps: bulletBlock(block, ["dep"]),
      skills: bulletBlock(block, ["skills"]),
      status: normalizeStatus(stored),
      statusRaw: stripMarkup(stored),
      aligned: true,
    })
  }

  return tasks
}

/**
 * Maps deliverable id to the verdict recorded for it anywhere in the document.
 *
 * Backlogs that omit a status column still record the outcome in a row-keyed
 * table, so this recovers both the bullet-list plans and truncated rows.
 */
function buildVerdicts(markdown: string): Map<string, string> {
  const verdicts = new Map<string, string>()

  for (const section of splitSections(markdown)) {
    for (const block of splitNested(section.lines)) {
      // A round ledger keeps the deliverable in the `### D1 — …` heading rather
      // than in a column, so the heading is the id source of last resort.
      const headingId = block.heading ? /^(D\d+)\b/i.exec(stripMarkup(block.heading))?.[1] : undefined

      for (const table of parseTables(block.lines)) {
        const header = table.header.map((cell) => stripMarkup(cell).toLowerCase())
        const verdictAt = header.findIndex(
          (cell) => cell.includes("verdict") || cell.includes("veredicto") || cell === "status" || cell === "estado",
        )
        if (verdictAt < 0) continue

        const idAt = header.findIndex(
          (cell) => cell === "d" || cell === "id" || cell === "#" || cell.includes("deliverable") || cell.includes("entrega"),
        )

        for (const cells of table.rows) {
          const columnId = idAt >= 0 ? /^D\d+$/i.exec(stripMarkup(cells[idAt] ?? ""))?.[0] : undefined
          const id = (columnId ?? headingId ?? "").toUpperCase()
          if (!id) continue

          // The column named `verdict` is not always the verdict: some ledgers put a
          // SHA there and record `APPROVED` under `review`. Prefer the named column,
          // then fall back to any cell that actually names a state.
          const preferred = stripMarkup(cells[verdictAt] ?? "")
          const chosen =
            normalizeStatus(preferred) !== "other"
              ? preferred
              : stripMarkup(cells.find((cell) => normalizeStatus(cell) !== "other") ?? "")

          // First verdict wins: the ledger records the earliest gate first.
          if (chosen && !verdicts.has(id)) verdicts.set(id, chosen)
        }
      }
    }
  }

  return verdicts
}

function parseBudget(section: Section, warnings: string[]): BudgetLine[] {
  const table = pickTable(section.lines, ["unit", "cap"])
  if (!table) {
    warnings.push("budget section has no table")
    return []
  }

  return table.rows.map((cells) => ({
    unit: stripMarkup(cells[0] ?? ""),
    cap: stripMarkup(cells[1] ?? ""),
    used: stripMarkup(cells[2] ?? ""),
    remaining: stripMarkup(cells[3] ?? ""),
    capValue: numeric(cells[1] ?? ""),
    usedValue: numeric(cells[2] ?? ""),
    remainingValue: numeric(cells[3] ?? ""),
  }))
}

/** Reads the round ledger, which nests one `### <deliverable>` heading per table. */
/** Maps the free-text `round` cell to a kind (spec §6). */
export function roundKind(round: string): RoundKind {
  const value = stripMarkup(round).toLowerCase()
  if (/^build/.test(value)) return "build"
  if (/^gate/.test(value)) return "gate"
  if (/^approve/.test(value)) return "approve"
  if (/^(?:r|review\s*r?)(\d+)(?:[- ].*)?$/.test(value)) return "review"
  if (/^\d+$/.test(value)) return "review"
  return "other"
}

/** Review-round ordinal, when the cell carries one (`r1`, `r1-code`, `review r1`, `2`). */
export function reviewNumberOf(round: string): number | undefined {
  const value = stripMarkup(round).toLowerCase()
  const match = /^(?:r|review\s*r?)(\d+)(?:[- ].*)?$/.exec(value) ?? /^(\d+)$/.exec(value)
  return match ? Number(match[1]) : undefined
}

/**
 * Resolves a ledger heading to a backlog id.
 *
 * The heading is prose (`"D1 — Acq-2 landing /"`), so a literal comparison with a
 * task id matches almost nothing. Longest prefix wins, and the following
 * character must not be word-like, so `D3b` beats `D3` and `D1` never matches
 * `D10`.
 */
export function resolveDeliverableId(
  heading: string | undefined,
  backlogIds: readonly string[],
): string | undefined {
  if (!heading) return undefined
  const text = stripMarkup(heading)
  const lower = text.toLowerCase()

  let best: string | undefined
  for (const id of backlogIds) {
    const needle = id.toLowerCase()
    if (!needle || !lower.startsWith(needle)) continue
    const next = lower.charAt(needle.length)
    if (next && /[a-z0-9]/i.test(next)) continue
    if (!best || id.length > best.length) best = id
  }
  if (best) return backlogIds.find((id) => id.toLowerCase() === best!.toLowerCase())

  const token = /^([A-Za-z]{1,3}\d+[A-Za-z0-9.]*)\b/.exec(text)
  if (!token) return undefined
  return backlogIds.find((id) => id.toLowerCase() === token[1].toLowerCase())
}

function parseRounds(
  section: Section,
  backlogIds: readonly string[],
  warnings: string[],
): { rounds: PlanRound[]; full: boolean } {
  const rounds: PlanRound[] = []
  let full = false
  const unresolved = new Set<string>()

  for (const block of splitNested(section.lines)) {
    const table = strictTable(block.lines, ["round", "verdict"])
    if (!table) continue

    const deliverable = block.heading ? stripMarkup(block.heading) : ""
    const deliverableId = resolveDeliverableId(block.heading, backlogIds)

    // A heading that looks like a deliverable but resolves to nothing would
    // otherwise turn into a phantom task, or a silent "violated" for the real one.
    if (deliverable && deliverableId === undefined && !/^final\b/i.test(deliverable)) {
      unresolved.add(deliverable)
    }

    const roundAt = headerIndex(table.header, "round")
    const verdictAt = headerIndex(table.header, "verdict")
    const modelAt = headerIndex(table.header, "model")
    const openCAt = headerIndex(table.header, "open c")
    const openMAt = headerIndex(table.header, "open m")
    const closedAt = headerIndex(table.header, "closed")
    const newAt = headerIndex(table.header, "new")
    const netAt = headerIndex(table.header, "net")
    const commitAt = headerIndex(table.header, "commit")

    if ([openCAt, openMAt, closedAt, newAt, netAt].every((index) => index >= 0)) full = true

    for (const cells of table.rows) {
      const round = stripMarkup(cells[roundAt >= 0 ? roundAt : 0] ?? "")
      const commit = commitAt >= 0 ? stripMarkup(cells[commitAt] ?? "") : ""
      rounds.push({
        deliverable,
        deliverableId,
        round,
        kind: roundKind(round),
        reviewNumber: reviewNumberOf(round),
        model: stripMarkup(cells[modelAt >= 0 ? modelAt : 1] ?? ""),
        verdict: stripMarkup(cells[verdictAt >= 0 ? verdictAt : 2] ?? ""),
        openCritical: numericCell(cells, openCAt),
        openMajor: numericCell(cells, openMAt),
        closed: numericCell(cells, closedAt),
        new: numericCell(cells, newAt),
        net: numericCell(cells, netAt),
        commit: commit.length > 0 ? commit : undefined,
      })
    }
  }

  for (const heading of unresolved) {
    warnings.push(`ledger heading not linked to a deliverable: ${heading.slice(0, 60)}`)
  }
  return { rounds, full }
}

/**
 * Reads the final-review table, keeping each perspective column as a verdict so
 * the four-perspective requirement can be checked instead of assumed.
 */
function parseFinalReview(section: Section): FinalReviewRound[] {
  const table = strictTable(section.lines, ["round"])
  if (!table) return []

  const roundAt = headerIndex(table.header, "round")
  const openCAt = headerIndex(table.header, "open c")
  const openMAt = headerIndex(table.header, "open m")
  const structural = new Set(["round", "open c", "open m", ""])

  return table.rows.map((cells) => {
    const perspectives: Record<string, string> = {}
    table.header.forEach((cell, index) => {
      const key = stripMarkup(cell).toLowerCase()
      if (structural.has(key)) return
      const value = stripMarkup(cells[index] ?? "")
      if (value.length > 0) perspectives[key] = value
    })

    return {
      round: stripMarkup(cells[roundAt >= 0 ? roundAt : 0] ?? ""),
      perspectives,
      openCritical: numericCell(cells, openCAt),
      openMajor: numericCell(cells, openMAt),
    }
  })
}

/** Collects `INV-n` ids declared by the plan, so coverage can be checked. */
function parseInvariants(sections: readonly Section[]): { ids: string[]; found: boolean } {
  const section =
    findSection(sections, /^cross-cutting invariants/, /^invariants/, /^invariantes/, /invariants/) 
  if (!section) return { ids: [], found: false }

  const ids: string[] = []
  for (const line of section.lines) {
    for (const match of line.matchAll(/\bINV-\d+\b/gi)) {
      const id = match[0].toUpperCase()
      if (!ids.includes(id)) ids.push(id)
    }
  }
  return { ids, found: true }
}

/** Reads the commits table. `null` means the table is absent, not that it was empty. */
function parseCommitRows(section: Section | undefined): CommitRow[] | null {
  if (!section) return null
  // Some ledgers name the column `commit` rather than `sha`.
  const table = strictTable(section.lines, ["sha"]) ?? strictTable(section.lines, ["commit"])
  if (!table) return null

  const shaAt = headerIndex(table.header, "sha", "commit")
  const scopeAt = headerIndex(table.header, "scope")
  const subjectAt = headerIndex(table.header, "subject", "message")

  return table.rows
    .map((cells) => {
      const sha = stripMarkup(cells[shaAt] ?? "")
      const scope = scopeAt >= 0 ? stripMarkup(cells[scopeAt] ?? "") : ""
      const subject = subjectAt >= 0 ? stripMarkup(cells[subjectAt] ?? "") : ""
      return {
        sha,
        scope: scope.length > 0 ? scope : undefined,
        subject: subject.length > 0 ? subject : undefined,
      }
    })
    .filter((row) => row.sha.length > 0)
}

/** Splits a section into `###` sub-blocks so each ledger table is attributed to its deliverable. */
function splitNested(lines: readonly string[]): { heading?: string; lines: string[] }[] {
  const blocks: { heading?: string; lines: string[] }[] = []
  let current: { heading?: string; lines: string[] } = { lines: [] }

  for (const line of lines) {
    const heading = /^#{3,6}\s+(.*?)\s*$/.exec(line)
    if (heading) {
      blocks.push(current)
      current = { heading: heading[1], lines: [] }
      continue
    }
    current.lines.push(line)
  }
  blocks.push(current)
  return blocks.filter((block) => block.heading !== undefined || block.lines.some((line) => line.trim().startsWith("|")))
}

/** Bullets that mean "there is nothing here", in the languages this repo uses. */
const PLACEHOLDER_ENTRY = /^(none|nenhuma?|n\/a|na|não aplicável|nao aplicavel|nothing|—|–|-|tbd|todo)$/i

/**
 * Bullets that record something already settled or explicitly non-blocking.
 *
 * The section keeps its history: plans write "(futuro, D4)", "(do plano anterior,
 * não bloqueiam este)" and "(nenhuma) decisão registada". Counting those as open
 * would mark a certified plan as carrying blockers it does not have.
 */
const SETTLED_ENTRY =
  /não bloqueia|nao bloqueia|do plano anterior|\bfuturo\b|\bresolvid|\bfechad|\bclosed\b|\baprovad|\bdecidid|\bregistad|\bnenhuma\b|\bnone\b|\bn\/a\b/i

function parseEscalations(section: Section | undefined): string[] {
  if (!section) return []
  return section.lines
    .filter((line) => /^\s*[-*]\s+/.test(line))
    .map((line) => stripMarkup(line.replace(/^\s*[-*]\s+/, "")))
    .filter((text) => text.length > 0)
    // The template ships a placeholder bullet, and plans write "- none" or
    // "- (nenhuma)" when nothing is open; neither is an escalation.
    .filter((text) => !/^<.*>$/.test(text))
    .filter((text) => !PLACEHOLDER_ENTRY.test(text.replace(/[()\[\]]/g, "").trim()))
    .filter((text) => !SETTLED_ENTRY.test(text))
}

function parseMeta(lines: readonly string[]): Record<string, string> {
  const meta: Record<string, string> = {}
  for (const line of lines) {
    const match = BULLET_META.exec(line.trim())
    if (match) meta[match[1].trim().toLowerCase()] = stripMarkup(match[2])
  }
  return meta
}

export function parseState(markdown: string): ParsedState {
  const sections = splitSections(markdown)
  const warnings: string[] = []

  const titleSection = sections.find((section) => section.level === 1)
  const title = titleSection ? stripMarkup(titleSection.heading.replace(/^Orchestration state\s*[—–-]\s*/i, "")) : undefined

  const backlog =
    findSection(sections, /^(delivery backlog|backlog|backlog de entrega)$/) ??
    findSection(sections, /backlog/)
  const budget =
    findSection(sections, /^budget/) ?? findSection(sections, /^orçamento/)
  const ledger =
    findSection(sections, /^(round ledger|ledger|registo de rondas)$/) ?? findSection(sections, /ledger/)
  const finalReview = findSection(sections, /^final review/, /^revisão final/)
  const commits = findSection(sections, /^commits$/)
  const escalations = findSection(sections, /^open escalations/, /^escalations/, /^escalações/)

  if (!backlog) warnings.push("no delivery backlog section found")
  if (!budget) warnings.push("no budget section found")

  const verdicts = buildVerdicts(markdown)

  let tasks: PlanTask[] = []
  if (backlog) {
    const fromTable = parseBacklogTable(backlog, warnings)
    tasks = fromTable && fromTable.length > 0 ? fromTable : parseBacklogHeadings(backlog, verdicts)
    if (tasks.length === 0) warnings.push("delivery backlog has no readable table or deliverable headings")
  }

  // A truncated row can omit the status column, or leave a dash in it; the
  // ledger usually recorded the verdict for that deliverable elsewhere in the
  // same document, so a placeholder is treated as "no status recorded".
  tasks = tasks.map((task) => {
    const placeholder = !task.statusRaw || /^[—–-]+$/.test(task.statusRaw)
    if (task.status !== "other" || !placeholder) return task
    const verdict = verdicts.get(task.id.toUpperCase())
    return verdict ? { ...task, status: normalizeStatus(verdict), statusRaw: stripMarkup(verdict) } : task
  })

  const parsedRounds = ledger ? parseRounds(ledger, tasks.map((task) => task.id), warnings) : { rounds: [], full: false }
  const parsedFinalReview = finalReview ? parseFinalReview(finalReview) : []
  const parsedInvariants = parseInvariants(sections)
  const commitRows = parseCommitRows(commits)
  const evidenceRefs = Array.from(
    new Set(Array.from(markdown.matchAll(/evidence\/[A-Za-z0-9._\/-]+/g)).map((match) => match[0].replace(/[.,;)]+$/, ""))),
  )
  const escalationList = parseEscalations(escalations)

  return {
    title: title || undefined,
    meta: parseMeta(sections.flatMap((section) => (section.level >= 1 ? section.lines : []))),
    tasks,
    budget: budget ? parseBudget(budget, warnings) : [],
    rounds: parsedRounds.rounds,
    roundColumns: parsedRounds.full ? "full" : "partial",
    finalReview: parsedFinalReview,
    invariants: parsedInvariants.ids,
    evidenceRefs,
    commitRows,
    escalations: escalationList,
    escalationCount: escalations ? escalationList.length : null,
    certified: /\bnot\s+certified\b/i.test(markdown) ? false : /\bcertified\b/i.test(markdown),
    sections: {
      // Presence of a round table, not of rows: an empty ledger is still a ledger.
      ledger: Boolean(ledger && strictTable(ledger.lines, ["round", "verdict"])),
      budget: Boolean(budget && strictTable(budget.lines, ["unit", "cap"])),
      finalReview: parsedFinalReview.length > 0,
      invariants: parsedInvariants.found,
      escalations: Boolean(escalations),
      acceptanceCriteria: tasks.some((task) => task.acceptanceCriteria !== undefined),
      backlog: Boolean(backlog && strictTable(backlog.lines, ["id", "status"])),
    },
    warnings,
  }
}

/* -------------------------------------------------------------------------- */
/* PLAN.md                                                                    */
/* -------------------------------------------------------------------------- */

interface ParsedPlan {
  readonly title?: string
  readonly goal?: string
}

/** Pulls the plan title and the first prose paragraph, which is the plan's intent. */
export function parsePlanDoc(markdown: string): ParsedPlan {
  const sections = splitSections(markdown)
  const heading = sections.find((section) => section.level === 1)
  const prose = sections
    .flatMap((section) => section.lines)
    .find((line) => {
      const text = line.trim()
      return text.length > 0 && !text.startsWith("#") && !text.startsWith("|") && !text.startsWith("-") && !text.startsWith(">")
    })

  return {
    title: heading ? stripMarkup(heading.heading) : undefined,
    goal: prose ? stripMarkup(prose).slice(0, 400) : undefined,
  }
}

/* -------------------------------------------------------------------------- */
/* Filesystem                                                                 */
/* -------------------------------------------------------------------------- */

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8")
  } catch {
    return undefined
  }
}

async function mtime(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs
  } catch {
    return undefined
  }
}

/** Lists plan slugs: directories under `.orchestration/` that actually hold a plan. */
export async function listPlanSlugs(root: string): Promise<string[]> {
  const directory = join(root, ORCHESTRATION_DIRNAME)
  let entries: Dirent[]
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return []
  }

  const slugs: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue
    const slug = entry.name
    const hasState = await mtime(join(directory, slug, "state.md"))
    const hasPlan = await mtime(join(directory, slug, "PLAN.md"))
    // `bin/` and other helper directories carry no state, so they are not plans.
    if (hasState !== undefined || hasPlan !== undefined) slugs.push(slug)
  }
  return slugs.sort()
}

/** Loads one plan, tolerating a missing `PLAN.md` or an unreadable ledger. */
export async function loadPlan(root: string, slug: string): Promise<PlanSnapshot> {
  const directory = join(root, ORCHESTRATION_DIRNAME, slug)
  const statePath = join(directory, "state.md")
  const planPath = join(directory, "PLAN.md")
  const warnings: string[] = []

  const [stateText, planText, certificationText, stateMtime, planMtime, evidenceMtime] = await Promise.all([
    readIfPresent(statePath),
    readIfPresent(planPath),
    readIfPresent(join(directory, "LAB-CERTIFICATION.md")),
    mtime(statePath),
    mtime(planPath),
    mtime(join(directory, "evidence")),
  ])

  if (!stateText) warnings.push("state.md is missing")
  if (!planText) warnings.push("PLAN.md is missing")

  const state = stateText ? parseState(stateText) : undefined
  const plan = planText ? parsePlanDoc(planText) : undefined
  warnings.push(...(state?.warnings ?? []))

  return composeSnapshot({
    slug,
    directory,
    state,
    plan,
    planText,
    stateText,
    planPath,
    statePath,
    warnings,
    updatedAt: stateMtime ?? planMtime ?? 0,
    hasEvidenceDir: evidenceMtime !== undefined,
    // The certification file is the record; a prose mention is only a fallback,
    // and it disagreed with reality on 7 of 29 plans.
    certified: certificationText !== undefined
      ? !/\bnot\s+certified\b/i.test(certificationText)
      : undefined,
  })
}

interface SnapshotInput {
  readonly slug: string
  readonly directory: string
  readonly state?: ParsedState
  readonly plan?: ParsedPlan
  readonly planText?: string
  readonly stateText?: string
  readonly planPath: string
  readonly statePath: string
  readonly warnings: readonly string[]
  readonly updatedAt: number
  readonly hasEvidenceDir?: boolean
  /** Overrides the prose guess; `undefined` keeps the parser's value. */
  readonly certified?: boolean
}

/** Builds a snapshot from parsed pieces; shared by `loadPlan` and in-memory tests. */
function composeSnapshot(input: SnapshotInput): PlanSnapshot {
  const state = input.state
  const tasks = state?.tasks ?? []

  return {
    slug: input.slug,
    directory: input.directory,
    title: state?.title || input.plan?.title || input.slug,
    goal: input.plan?.goal,
    branch: state?.meta["branch"],
    coordinator: state?.meta["coordinator"],
    started: state?.meta["started"],
    planRef: state?.meta["plan ref"],
    repoRoot: repoRootPath(state?.meta["repo root"] ?? state?.meta["repo"]),
    planFile: input.planText ? input.planPath : undefined,
    stateFile: input.stateText ? input.statePath : undefined,
    tasks,
    budget: state?.budget ?? [],
    rounds: state?.rounds ?? [],
    roundColumns: state?.roundColumns ?? "partial",
    finalReview: state?.finalReview ?? [],
    invariants: state?.invariants ?? [],
    evidenceRefs: state?.evidenceRefs ?? [],
    hasEvidenceDir: input.hasEvidenceDir ?? false,
    contentHash: input.stateText ? createHash("sha256").update(input.stateText).digest("hex") : undefined,
    commitRows: state?.commitRows ?? [],
    deliverables: tasks.length,
    approved: tasks.filter((task) => task.status === "approved").length,
    // Junk rows (`push`, `fix`, `—`) must not satisfy a drift rule that looks for
    // "new round rows".
    roundsRecorded: state?.rounds.filter((row) => row.kind !== "other").length ?? 0,
    finalReviewRounds: state?.finalReview.length ?? 0,
    commits: state?.commitRows ? state.commitRows.length : null,
    escalations: state?.escalations ?? [],
    escalationCount: state?.escalationCount ?? null,
    certified: input.certified ?? state?.certified ?? false,
    sections: state?.sections ?? {
      ledger: false,
      budget: false,
      finalReview: false,
      invariants: false,
      escalations: false,
      acceptanceCriteria: false,
      backlog: false,
    },
    updatedAt: input.updatedAt,
    warnings: [...input.warnings],
  }
}

/**
 * Builds a snapshot from markdown alone.
 *
 * Exported so rules can be tested against a plan without a filesystem: the same
 * composition path `loadPlan` uses, which keeps fixtures honest.
 */
export function snapshotFromMarkdown(
  slug: string,
  markdown: string,
  options: { directory?: string; planMarkdown?: string; updatedAt?: number } = {},
): PlanSnapshot {
  const state = parseState(markdown)
  const plan = options.planMarkdown ? parsePlanDoc(options.planMarkdown) : undefined
  return composeSnapshot({
    slug,
    directory: options.directory ?? `/virtual/${slug}`,
    state,
    plan,
    planText: options.planMarkdown,
    stateText: markdown,
    planPath: `${options.directory ?? `/virtual/${slug}`}/PLAN.md`,
    statePath: `${options.directory ?? `/virtual/${slug}`}/state.md`,
    warnings: state.warnings,
    updatedAt: options.updatedAt ?? 0,
  })
}

/** Loads every plan under `root`, newest activity first. */
export async function loadPlans(root: string): Promise<PlanSnapshot[]> {
  const slugs = await listPlanSlugs(root)
  const plans = await Promise.all(slugs.map((slug) => loadPlan(root, slug)))
  return plans.sort((left, right) => right.updatedAt - left.updatedAt)
}

/**
 * Loads every plan *near* `root`: the ones under `root` itself plus those owned
 * by any immediate child directory that keeps its own `.orchestration/`.
 *
 * A session is usually opened at a workspace parent (the session directory, or
 * `$HOME`) while a plan lives one level down in a nested repository. Resolving
 * and listing a single root would show the parent's plans and silently hide the
 * nested one, so the panel lists the union instead. Merged newest-activity-first
 * and deduplicated by plan directory, so the same plan is never listed twice but
 * two roots that happen to share a slug are both kept.
 */
export async function loadPlansNearby(root: string): Promise<PlanSnapshot[]> {
  const roots = [...new Set([root, ...(await scanChildren(root))])]
  const loaded = await Promise.all(roots.map((candidate) => loadPlans(candidate)))
  const byDirectory = new Map<string, PlanSnapshot>()
  for (const plans of loaded) {
    for (const plan of plans) {
      if (!byDirectory.has(plan.directory)) byDirectory.set(plan.directory, plan)
    }
  }
  return [...byDirectory.values()].sort((left, right) => right.updatedAt - left.updatedAt)
}

/**
 * Finds the directory that owns `.orchestration/`, walking up from `start`.
 *
 * The orchestrator writes into the repository it runs in, which may be a
 * worktree nested inside a larger checkout, so the metrics server and the panel
 * both need this lookup rather than assuming the launch directory.
 */
export async function findOrchestrationRoot(start: string, maxDepth = 4): Promise<string> {
  let directory = start
  for (let depth = 0; depth <= maxDepth; depth++) {
    const candidates = await listPlanSlugs(directory)
    if (candidates.length > 0) return directory
    const parent = join(directory, "..")
    if (parent === directory) break
    directory = parent
  }
  return start
}

/**
 * Scans immediate subdirectories for a workspace that owns plans.
 *
 * A globally installed plugin can be loaded for a parent location (`$HOME`)
 * while the plans live in a workspace directly below it, which no upward walk
 * can find. Only one level is scanned, hidden and dependency directories are
 * skipped, and the walk is capped so a large home directory stays cheap.
 */
async function scanChildren(directory: string, maxEntries = 200): Promise<string[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return []
  }

  const found: string[] = []
  let checked = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue
    if (checked++ >= maxEntries) break
    const child = join(directory, entry.name)
    if ((await listPlanSlugs(child)).length > 0) found.push(child)
  }
  return found
}

/** Picks the candidate whose newest plan was touched most recently. */
async function mostActive(candidates: readonly string[]): Promise<string | undefined> {
  const scored = await Promise.all(
    candidates.map(async (candidate) => {
      const slugs = await listPlanSlugs(candidate)
      const times = await Promise.all(
        slugs.map((slug) => mtime(join(candidate, ORCHESTRATION_DIRNAME, slug, "state.md"))),
      )
      return { candidate, latest: Math.max(0, ...times.map((time) => time ?? 0)) }
    }),
  )

  scored.sort((left, right) => right.latest - left.latest)
  return scored[0]?.candidate
}

/**
 * Resolves the root from several candidate directories, in priority order.
 *
 * The plugin instance is not necessarily loaded for the project that owns the
 * plans: a global install can be loaded with `$HOME` as its location while the
 * plans live in a workspace below it. Each candidate is therefore walked
 * upwards first, then its immediate children are searched, and the first hit
 * wins. When nothing is found the first candidate is returned so a plan created
 * later is still discovered.
 */
export async function resolveOrchestrationRoot(candidates: readonly string[], maxDepth = 4): Promise<string> {
  const seen = new Set<string>()

  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    const root = await findOrchestrationRoot(candidate, maxDepth)
    if ((await listPlanSlugs(root)).length > 0) return root
  }

  for (const candidate of candidates) {
    if (!candidate) continue
    const children = await scanChildren(candidate)
    const best = await mostActive(children)
    if (best) return best
  }

  return candidates.find((candidate) => candidate && candidate.length > 0) ?? process.cwd()
}

/** Counts tasks per canonical status, always including zero entries for a stable metric shape. */
export function taskCounts(plan: PlanSnapshot): Record<TaskStatus, number> {
  const counts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as Record<TaskStatus, number>
  for (const task of plan.tasks) counts[task.status] += 1
  return counts
}


/* -------------------------------------------------------------------------- */
/* Plan listing phases                                                        */
/* -------------------------------------------------------------------------- */

/** Lifecycle phase a plan occupies in the plan listing filter. */
export type PlanPhase = "open" | "ongoing" | "closed"

/** Filter state of the plan listing: every phase, or just one. */
export type PhaseFilter = "all" | PlanPhase

/**
 * Classifies a plan for the listing filter. Certification or a fully approved
 * backlog closes it; no approvals and no active work means it has not started;
 * anything in between is on-going.
 */
export function planPhase(plan: PlanSnapshot): PlanPhase {
  if (plan.certified) return "closed"
  if (plan.deliverables > 0 && plan.approved >= plan.deliverables) return "closed"
  const counts = taskCounts(plan)
  if (plan.approved === 0 && counts.in_progress + counts.blocked + counts.escalated === 0) return "open"
  return "ongoing"
}

/** How many plans sit in each phase, plus the total, for the filter header. */
export function phaseCounts(plans: readonly PlanSnapshot[]): Record<PhaseFilter, number> {
  const counts: Record<PhaseFilter, number> = { all: plans.length, open: 0, ongoing: 0, closed: 0 }
  for (const plan of plans) counts[planPhase(plan)] += 1
  return counts
}

