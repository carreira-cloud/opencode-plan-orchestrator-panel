/**
 * Matrix↔session reconciliation at startup (harness contract #1).
 *
 * The matrix (`orchestrator-matrix.json`) declares which model each role runs;
 * the panel and the launcher start without ever checking that what actually
 * runs matches. The harness recorded exactly this drift: the live coordinator
 * session ran the build model while the matrix's coordinator row declared
 * another (assessment 2026-12-31, alavanca 3 — «reconciliação matriz↔sessão
 * no arranque»). `reconcile` compares the two and reports:
 *
 * - divergence → a finding naming role, declared and observed;
 * - not observable → unknown with a reason — never a false pass.
 *
 * Observation is best-effort and injectable: `reconcile` itself is pure, the
 * wiring decides how the observation is obtained. `observeRoles` is the
 * default source: it reads the OpenCode service file and queries the session
 * API, read-only. When the coordinator model is not observable, unknown with
 * a reason is the CORRECT outcome — the panel never fabricates observability.
 *
 * Read-only by construction (invariant 2): reads files, issues GET requests,
 * reports. Never writes, restarts or spawns anything.
 */
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { defaultAgentsDir, type Matrix } from "./launch.ts"

/** What the wiring observed for one role. */
export interface RoleObservation {
  /** The model the running session uses, in `provider/model` form. */
  readonly model?: string
  /** Why the role could not be observed; used when `model` is absent. */
  readonly reason?: string
}
/** Per-role observations, keyed by the matrix role name. */
export type Observado = Readonly<Record<string, RoleObservation>>

export type ReconcileRoleStatus = "match" | "finding" | "unknown"
export interface ReconcileRole {
  readonly role: string
  readonly status: ReconcileRoleStatus
  /** What the matrix declares for the role; empty when the row is malformed. */
  readonly declared: readonly string[]
  readonly observed?: string
  /** Why the role is unknown; set when `status` is `"unknown"`. */
  readonly reason?: string
}
export interface ReconcileFinding {
  readonly role: string
  readonly declared: readonly string[]
  readonly observed: string
  /** Human text naming role, declared and observed. */
  readonly message: string
}
export interface ReconcileUnknown {
  readonly role: string
  readonly reason: string
}
export interface ReconcileReport {
  /** True only when every declared role was observed AND matched. */
  readonly ok: boolean
  readonly roles: readonly ReconcileRole[]
  readonly findings: readonly ReconcileFinding[]
  readonly unknowns: readonly ReconcileUnknown[]
}

/**
 * Roles the panel cannot map to any session; only the coordinator is
 * addressable. Exported because the reason is the marker that separates
 * never-observable (structural — true of every launch) from merely-unobserved
 * (this time): the startup surfaces keep reporting it, the per-launch
 * warnings drop it (final r1 m-1).
 */
export const ROLE_NOT_MAPPED = "no session maps to this role from the panel"
const DEFAULT_TIMEOUT_MS = 2000

/** The models a matrix row declares: one id, a list of ids, or nothing usable. */
function declaredModels(value: unknown): readonly string[] {
  if (typeof value === "string" && value.trim().length > 0) return [value.trim()]
  if (Array.isArray(value) && value.length > 0) {
    const models = value.map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    if (models.every((model) => model.length > 0)) return models
  }
  return []
}

/**
 * Compares what the matrix declares for each role with what was observed.
 *
 * Pure: the observation arrives as an argument, so the wiring decides how it
 * is obtained and the function never touches the world. A role is `match`
 * only when it was observed and the observed model is one the row declares;
 * everything else is a `finding` (divergence) or an `unknown` (with a
 * reason). `ok` stays false while any role is unknown — an unobserved role
 * is never a pass.
 */
export function reconcile(matrix: Matrix | undefined, observado?: Observado): ReconcileReport {
  const entries = Object.entries(matrix?.models ?? {})
  if (!matrix || entries.length === 0) {
    return {
      ok: false,
      roles: [],
      findings: [],
      unknowns: [{ role: "matrix", reason: matrix ? "matrix declares no models rows" : "model matrix is unreadable" }],
    }
  }
  const roles: ReconcileRole[] = []
  const findings: ReconcileFinding[] = []
  const unknowns: ReconcileUnknown[] = []
  for (const [role, value] of entries) {
    const declared = declaredModels(value)
    if (declared.length === 0) {
      const reason = `matrix row "${role}" is not a model id or a list of model ids`
      roles.push({ role, status: "unknown", declared: [], reason })
      unknowns.push({ role, reason })
      continue
    }
    const observation = observado?.[role]
    const observed = typeof observation?.model === "string" && observation.model.trim().length > 0 ? observation.model.trim() : undefined
    if (observed === undefined) {
      const reason = observation?.reason ?? "not observed"
      roles.push({ role, status: "unknown", declared, reason })
      unknowns.push({ role, reason })
      continue
    }
    if (declared.includes(observed)) {
      roles.push({ role, status: "match", declared, observed })
      continue
    }
    const message = `role "${role}" runs ${observed} but the matrix declares ${declared.join(" | ")}`
    roles.push({ role, status: "finding", declared, observed })
    findings.push({ role, declared, observed, message })
  }
  return { ok: findings.length === 0 && unknowns.length === 0, roles, findings, unknowns }
}

/** One log line: every drift, then every unknown grouped by reason. */
export function formatReconcileLine(report: ReconcileReport): string {
  const parts: string[] = []
  for (const finding of report.findings) {
    parts.push(`drift ${finding.role}: declared ${finding.declared.join(" | ")}, observed ${finding.observed}`)
  }
  for (const [reason, list] of unknownsByReason(report.unknowns)) {
    parts.push(`unknown ${list.join("/")}: ${reason}`)
  }
  if (parts.length === 0) parts.push(`ok: ${report.roles.length} role(s) match`)
  return parts.join(" · ")
}

/**
 * The reconcile result as preflight warnings — shown, never blocking.
 *
 * One warning per drift; the remaining unknowns collapse into ONE aggregated
 * line so a blind launch says so once, not once per role. Structurally-
 * unmapped roles (final r1 m-1: `ROLE_NOT_MAPPED` — true of every launch)
 * never warn per launch: the startup surfaces (log line, chip) keep reporting
 * them in full, and a permanent per-launch warning is unsignalable noise in a
 * harness whose purpose is honest signalling. Never a false pass: everything
 * still unknown is reported, once, with its reason.
 */
export function describeReconcileWarnings(report: ReconcileReport): string[] {
  const warnings = report.findings.map((finding) => `reconcile: ${finding.message}`)
  const unknown = report.unknowns.filter((entry) => entry.reason !== ROLE_NOT_MAPPED)
  const groups = unknownsByReason(unknown)
  if (groups.size > 0) {
    const parts = [...groups].map(([reason, roles]) => `${roles.join(", ")} (${reason})`)
    warnings.push(`reconcile: not observable — ${parts.join("; ")}`)
  }
  return warnings
}

function unknownsByReason(unknowns: readonly ReconcileUnknown[]): Map<string, string[]> {
  const byReason = new Map<string, string[]>()
  for (const entry of unknowns) {
    const list = byReason.get(entry.reason) ?? []
    list.push(entry.role)
    byReason.set(entry.reason, list)
  }
  return byReason
}

/** The footer chip for one reconcile report; `undefined` when there is no report. */
export interface ReconcileChip {
  readonly text: string
  readonly tone: "ok" | "warn" | "err"
}
export function reconcileChip(report: ReconcileReport | undefined): ReconcileChip | undefined {
  if (!report) return undefined
  if (report.findings.length > 0) {
    return { text: `⟳ drift: ${report.findings.map((finding) => finding.role).join(", ")}`, tone: "err" }
  }
  const matched = report.roles.filter((role) => role.status === "match").length
  if (report.unknowns.length > 0 || report.roles.length === 0) {
    // Silence would hide an unverified state — the failure class this closes.
    return matched > 0
      ? { text: `⟳ ${matched}/${report.roles.length} roles ok · ${report.unknowns.length} unknown`, tone: "warn" }
      : { text: "⟳ reconcile: unknown", tone: "warn" }
  }
  return { text: `⟳ ${matched} role(s) match`, tone: "ok" }
}

/**
 * The chip for one matrix and one observation, in a single call.
 *
 * The TUI's glue — reconcile the matrix against the observation, then chip
 * the result — is a named function so the composition itself is behaviourally
 * testable: deleting or rewiring it in the component changes a call site,
 * not just an untested inline expression.
 */
export function chipFrom(matrix: Matrix | undefined, observado?: Observado): ReconcileChip | undefined {
  return reconcileChip(reconcile(matrix, observado))
}

export interface ObserveOptions {
  /** OpenCode service file; defaults to `$XDG_STATE_HOME/opencode/service.json` (or `~/.local/state/...`). */
  readonly servicePath?: string
  /** Directory holding agent definitions; defaults to the global config (same resolver as the preflight). */
  readonly agentsDir?: string
  /** Wall-clock budget for the session API query, in milliseconds. Defaults to 2000. */
  readonly timeoutMs?: number
}
interface ServiceInfo {
  readonly url: string
  readonly password: string
}
interface SessionRow {
  readonly parentID?: string
  readonly agent?: string
  readonly model?: { readonly providerID?: string; readonly id?: string }
}

function defaultServicePath(): string {
  // Same convention as history.ts: the XDG state dir when the host sets one.
  const base = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state")
  return join(base, "opencode", "service.json")
}

/** `string` result = the reason observation is impossible; never throws. */
function readServiceFile(path: string): ServiceInfo | string {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { url?: unknown; password?: unknown }
    if (typeof parsed.url !== "string" || parsed.url.length === 0) return "service file has no url"
    if (typeof parsed.password !== "string" || parsed.password.length === 0) return "service file has no password"
    return { url: parsed.url, password: parsed.password }
  } catch {
    return `service file not readable at ${path}`
  }
}

/** The display name the orchestrator agent declares; sessions show that name. */
function orchestratorAgentName(agentsDir: string): { name?: string; reason?: string } {
  const file = join(agentsDir, "orchestrator.md")
  try {
    const text = readFileSync(file, "utf8")
    const block = /^---\s*\n([\s\S]*?)\n---/.exec(text)?.[1] ?? text
    const name = /^name:\s*(.+)$/m.exec(block)?.[1]?.trim().replace(/^["']|["']$/g, "")
    if (!name) return { reason: `orchestrator agent at ${file} names no agent` }
    return { name }
  } catch {
    return { reason: `orchestrator agent definition unreadable at ${file}` }
  }
}

/**
 * The model of the root sessions running the orchestrator agent.
 *
 * Root sessions only: a subagent session is not the coordinator, however its
 * model looks. Sessions that disagree are reported as such — the panel does
 * not pick a winner by guessing.
 */
async function fetchCoordinatorModel(service: ServiceInfo, agentName: string, timeoutMs: number): Promise<RoleObservation> {
  let response: Response
  try {
    const auth = `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`
    response = await fetch(`${service.url}/api/session`, {
      headers: { authorization: auth },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    return { reason: `session API unreachable (${error instanceof Error ? error.message : String(error)})` }
  }
  if (!response.ok) return { reason: `session API answered ${response.status}` }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { reason: "session API answered with invalid JSON" }
  }
  const rows = (Array.isArray(body) ? body : (body as { data?: unknown }).data) as SessionRow[] | undefined
  if (!Array.isArray(rows)) return { reason: "session API returned no session list" }
  const roots = rows.filter((row) => !row.parentID && row.agent === agentName)
  if (roots.length === 0) return { reason: `no root session running agent "${agentName}"` }
  const models = new Set<string>()
  for (const row of roots) {
    const provider = row.model?.providerID
    const id = row.model?.id
    if (typeof provider === "string" && typeof id === "string" && provider.length > 0 && id.length > 0) models.add(`${provider}/${id}`)
  }
  if (models.size === 0) return { reason: `no root session running agent "${agentName}" reports a model` }
  if (models.size > 1) return { reason: `coordinator sessions disagree: ${[...models].join(", ")}` }
  return { model: [...models][0] }
}

/**
 * Best-effort observation of every role the matrix declares.
 *
 * Only the coordinator role maps to a session (the orchestrator agent); every
 * other role gets an explicit not-mapped reason so the report stays honest
 * instead of silently skipping. Never throws and never writes: each failure
 * degrades to a reason the reconcile report will carry.
 */
export async function observeRoles(matrix: Matrix | undefined, options: ObserveOptions = {}): Promise<Observado> {
  const roles = Object.keys(matrix?.models ?? {})
  const observation: Record<string, RoleObservation> = {}
  if (roles.length === 0) return observation
  const service = readServiceFile(options.servicePath ?? defaultServicePath())
  for (const role of roles) {
    if (role !== "coordinator") {
      observation[role] = { reason: ROLE_NOT_MAPPED }
      continue
    }
    if (typeof service === "string") {
      observation[role] = { reason: service }
      continue
    }
    const agent = orchestratorAgentName(options.agentsDir ?? defaultAgentsDir())
    if (!agent.name) {
      observation[role] = { reason: agent.reason ?? "orchestrator agent name unknown" }
      continue
    }
    observation[role] = await fetchCoordinatorModel(service, agent.name, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  }
  return observation
}