/**
 * Launching a run from the panel, with the checks that make it defensible.
 *
 * A keypress that starts an orchestrator run spends real budget on a local
 * single-slot provider and can open a gate that should not be opened. So the
 * launch is gated: a pure preflight decides whether it may happen, the panel shows
 * the exact command and the remaining budget, and only then does a confirmation
 * spawn anything.
 *
 * `preflight` is pure apart from reading the matrix and the agent file, so every
 * rule below is unit-tested.
 */

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { PlanSnapshot, PlanTask } from "./state.ts"
import { describeReconcileWarnings, reconcile, type Observado } from "./reconcile.ts"

export interface LaunchOptions {
  /** Orchestrator model matrix; defaults to the installation's file. */
  readonly matrixPath?: string
  /** Directory holding agent definitions; defaults to the global config. */
  readonly agentsDir?: string
  /** Agent to run; when omitted the CLI default is used. */
  readonly agent?: string
  /**
   * Session observation for the reconcile (harness contract #1). When absent,
   * every role the matrix declares is reported unknown with a reason — the
   * warnings are non-blocking either way.
   */
  readonly observado?: Observado
}

export interface Preflight {
  readonly ok: boolean
  /** Reasons the launch must not happen; any entry blocks. */
  readonly blockers: readonly string[]
  /** Conditions worth showing but not blocking. */
  readonly warnings: readonly string[]
  readonly model?: string
  readonly agent?: string
  /** argv for `opencode`, ready to spawn. */
  readonly command?: readonly string[]
}

const BUILD_FLOOR = 2

// Exported for the agreement check (core/agreement.ts): it must resolve the
// matrix through the SAME path the preflight reads, or the two drift apart —
// the failure HARNESS.md records ("the panel's README example fed `~` to
// `readFileSync` unexpanded"). Behaviour is unchanged; only visibility is.
export function defaultMatrixPath(): string {
  return join(homedir(), ".config", "opencode", "orchestrator-matrix.json")
}

// Exported for the agreement check, for the same reason as defaultMatrixPath.
export function defaultAgentsDir(): string {
  return join(homedir(), ".config", "opencode", "agents")
}

export interface Matrix {
  readonly models?: Record<string, unknown>
  readonly singleSlot?: readonly string[]
}

// Exported for the agreement check: same parse, same unreadable-matrix
// semantics (`undefined`), so both sides see the matrix identically.
export function readMatrix(path: string): Matrix | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Matrix
  } catch {
    return undefined
  }
}

/** Remaining subagent runs, or `undefined` when the ledger cannot say. */
function remainingRuns(plan: PlanSnapshot): number | undefined {
  const line = plan.budget.find((entry) => /subagent runs/i.test(entry.unit))
  return line?.remainingValue
}

/**
 * Decides whether a run may be launched for this plan (and optionally one
 * deliverable).
 *
 * The rules are the protocol's own, not invented here: never launch with fewer
 * than two runs of budget (that is the escalation floor), never run a deliverable
 * that is already approved, and never auto-resume past an open escalation — an
 * escalation exists precisely to require a decision.
 */
export async function preflight(
  plan: PlanSnapshot,
  task: PlanTask | undefined,
  options: LaunchOptions = {},
): Promise<Preflight> {
  const blockers: string[] = []
  const warnings: string[] = []

  const matrixPath = options.matrixPath ?? defaultMatrixPath()
  const agentsDir = options.agentsDir ?? defaultAgentsDir()
  const matrix = readMatrix(matrixPath)

  if (!matrix) blockers.push(`model matrix not readable: ${matrixPath}`)
  const model = typeof matrix?.models?.build === "string" ? (matrix.models.build as string) : undefined
  if (matrix && !model) blockers.push("model matrix has no models.build row")

  // Prefer the coordinator persona when it is installed: a run that resumes a plan
  // should speak the protocol, not the CLI default.
  const installed = join(agentsDir, "orchestrator.md")
  const agent = options.agent ?? (existsSync(installed) ? "orchestrator" : undefined)

  if (agent) {
    const agentFile = join(agentsDir, `${agent}.md`)
    if (!existsSync(agentFile)) blockers.push(`agent "${agent}" has no definition at ${agentFile}`)
    else if (!options.agent) warnings.push(`using the installed "${agent}" agent (no explicit selection)`)
  } else {
    warnings.push("no agent selected: the run uses the CLI default agent")
  }

  if (!plan.sections.ledger) blockers.push("plan has no round ledger: nothing to resume from")

  if (task) {
    if (task.status === "approved") blockers.push(`${task.id} is already approved`)
  } else if (plan.tasks.length > 0 && plan.approved === plan.deliverables) {
    blockers.push("every deliverable is approved: there is no work to resume")
  }

  const remaining = remainingRuns(plan)
  if (remaining === undefined) blockers.push("budget: 'subagent runs' remaining is not readable")
  else if (remaining < BUILD_FLOOR) blockers.push(`budget: ${remaining} run(s) remaining (floor is ${BUILD_FLOOR})`)

  if ((plan.escalationCount ?? 0) > 0) {
    // Not a blocker: the protocol escalates to ask the operator for a decision, and
    // confirming this launch is that decision. Hiding it would be worse, so it is
    // shown in the confirmation dialog.
    warnings.push(`open escalation recorded: ${plan.escalations[0]?.slice(0, 120) ?? "see state.md"}`)
  }

  if (model && matrix?.singleSlot?.some((provider) => model.startsWith(`${provider}/`))) {
    warnings.push(`${model} lives on a single-slot provider: a second concurrent run will swap models`)
  }

  // Contract #1 (assessment 2026-12-31, alavanca 3): what the matrix declares
  // versus what is observable. Non-blocking by design: a drift or a gap is
  // shown to the operator, but the launch decision stays theirs.
  if (matrix) warnings.push(...describeReconcileWarnings(reconcile(matrix, options.observado)))

  const ok = blockers.length === 0
  if (!ok || !model) return { ok, blockers, warnings, model, agent }

  const title = task ? `${plan.slug} ${task.id}` : `${plan.slug} resume`
  const command = [
    "run",
    "--title",
    title,
    "--model",
    model,
    ...(agent ? ["--agent", agent] : []),
  ]

  return { ok, blockers, warnings, model, agent, command }
}

/**
 * Finds the `plannotator` CLI on disk.
 *
 * The npm plugin is only a wrapper: it shells out to this binary. Dispatching its
 * slash command would start an agent turn (the command is a prompt template), so
 * the panel spawns the binary itself and needs to know it exists first.
 */
export function resolvePlannotatorBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
  extra: readonly string[] = [join(homedir(), ".local", "bin")],
): string | undefined {
  const candidates: string[] = []
  for (const directory of (env.PATH ?? "").split(":")) {
    if (directory.length > 0) candidates.push(join(directory, "plannotator"))
  }
  for (const directory of extra) candidates.push(join(directory, "plannotator"))

  return candidates.find((candidate) => existsSync(candidate))
}

/** Human-readable summary shown in the confirmation dialog. */
export function describeLaunch(plan: PlanSnapshot, task: PlanTask | undefined, check: Preflight): string {
  const remaining = remainingRuns(plan)
  return [
    `plan: ${plan.slug}`,
    task ? `deliverable: ${task.id} (${task.status})` : `next: ${plan.tasks.find((entry) => entry.status !== "approved")?.id ?? "—"}`,
    `model: ${check.model ?? "—"}`,
    `agent: ${check.agent ?? "(CLI default)"}`,
    `budget remaining: ${remaining === undefined ? "unknown" : `${remaining} run(s)`}`,
    ...check.warnings.map((warning) => `note: ${warning}`),
    "",
    "This spends real budget and writes to the plan ledger.",
  ].join("\n")
}
