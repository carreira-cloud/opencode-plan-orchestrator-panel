/**
 * Snapshot history, used to detect transitions no single read can show.
 *
 * Nothing is written under `.orchestration/`: the plugin owns
 * `$XDG_STATE_HOME/opencode/plan-orchestrator-panel/<slug>.json`, a ring of the
 * last 50 readings. A reading is only stored when `state.md` actually changed, so
 * a 3 s panel refresh does not fill the ring with copies.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { PlanAudit, PreviousSnapshot } from "./audit.ts"
import type { PlanSnapshot } from "./state.ts"

const RING = 50

/**
 * Snapshot schema version.
 *
 * v2 added a finding-key suffix (`:id`) for rules that emit several findings
 * without a deliverable. Diffing a v1 key set against a v2 one would report every
 * such finding as `fixed` *and* `new` at once, so an older reading is ignored.
 */
const SNAPSHOT_VERSION = 2

export function historyDir(): string {
  const base = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state")
  return join(base, "opencode", "plan-orchestrator-panel")
}

export function historyPath(slug: string): string {
  return join(historyDir(), `${slug}.json`)
}

/** Reads the stored ring, treating a corrupt file as empty rather than fatal. */
export async function readHistory(slug: string): Promise<PreviousSnapshot[]> {
  try {
    const raw = await readFile(historyPath(slug), "utf8")
    const parsed = JSON.parse(raw) as { version?: number; snapshots?: PreviousSnapshot[] }
    // A reading written by an older schema carries keys that no longer match.
    if (typeof parsed.version === "number" && parsed.version < SNAPSHOT_VERSION) return []
    return Array.isArray(parsed.snapshots) ? parsed.snapshots : []
  } catch {
    return []
  }
}

/** Projects the current reading into the shape the drift rules consume. */
export function toSnapshot(plan: PlanSnapshot, audit: PlanAudit, at = Date.now()): PreviousSnapshot {
  const budgetUsed: Record<string, number> = {}
  for (const line of plan.budget) {
    if (line.usedValue !== undefined) budgetUsed[line.unit] = line.usedValue
  }

  return {
    hash: plan.contentHash ?? `${plan.slug}:${at}`,
    at,
    verdict: audit.verdict,
    // The state belongs to the rule that owns the finding: an `m` advisory on a
    // passing rule is not a violation, and recording it as one corrupts the diff.
    findings: audit.findings.map((finding) => ({
      key: finding.key,
      state: audit.rules.find((rule) => rule.id === finding.ruleId)?.state ?? "violated",
      severity: finding.severity,
    })),
    counters: {
      approved: plan.approved,
      approvedIds: plan.tasks.filter((task) => task.status === "approved").map((task) => task.id),
      // `0` and "the section is gone" are different facts; the drift rules rely on it.
      deliverables: plan.sections.backlog ? plan.deliverables : null,
      rounds: plan.sections.ledger ? plan.roundsRecorded : null,
      commits: plan.commits,
      escalations: plan.escalationCount,
      budgetUsed,
    },
  }
}

/**
 * Appends a reading when it differs from the newest one, keeping the ring capped.
 *
 * The write is atomic (`tmp` + rename) so a crash cannot leave a half file; a
 * failure to persist is reported by throwing, and callers treat history as
 * optional.
 */
/** Serialises writes per plan so two callers cannot interleave read-modify-write. */
const writeQueue = new Map<string, Promise<unknown>>()

export async function appendSnapshot(slug: string, snapshot: PreviousSnapshot): Promise<PreviousSnapshot[]> {
  const previous = writeQueue.get(slug) ?? Promise.resolve()
  const next = previous.then(
    () => writeSnapshot(slug, snapshot),
    () => writeSnapshot(slug, snapshot),
  )
  writeQueue.set(slug, next.catch(() => undefined))
  return next
}

async function writeSnapshot(slug: string, snapshot: PreviousSnapshot): Promise<PreviousSnapshot[]> {
  const existing = await readHistory(slug)
  const newest = existing[existing.length - 1]
  if (newest && newest.hash === snapshot.hash) return existing

  const next = [...existing, snapshot].slice(-RING)
  const path = historyPath(slug)
  await mkdir(dirname(path), { recursive: true })

  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify({ version: SNAPSHOT_VERSION, snapshots: next }, null, 0), "utf8")
  await rename(temporary, path)
  return next
}

export interface FindingDiff {
  readonly new: string[]
  readonly fixed: string[]
  readonly changed: string[]
  readonly stillOpen: string[]
}

/** Compares two readings by stable finding key. */
export function diffFindings(
  previous: PreviousSnapshot | undefined,
  current: PreviousSnapshot,
): FindingDiff {
  const before = new Map((previous?.findings ?? []).map((finding) => [finding.key, finding]))
  const now = new Map(current.findings.map((finding) => [finding.key, finding]))
  const added: string[] = []
  const fixed: string[] = []
  const changed: string[] = []
  const stillOpen: string[] = []

  for (const [key, finding] of now) {
    const old = before.get(key)
    if (!old) added.push(key)
    else if (old.state !== finding.state || old.severity !== finding.severity) changed.push(key)
    else stillOpen.push(key)
  }
  for (const key of before.keys()) {
    if (!now.has(key)) fixed.push(key)
  }

  return { new: added, fixed, changed, stillOpen }
}
