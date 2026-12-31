/**
 * The one agreement check the harness asks for (HARNESS.md, "What is missing" #2).
 *
 * The composition has four contracts that nothing verified until now, and each
 * one failed in practice at least once:
 *
 * 1. `agent-roles` — the roles the orchestrator agent names (`models.*`) exist
 *    in the matrix;
 * 2. `build-agreement` — the matrix the launch preflight resolves is the one
 *    the agent reads (path with `~` expanded), and its `models.build` has the
 *    `provider/model` shape;
 * 3. `ledger-parse` — every `state.md` under `.orchestration/` parses with
 *    zero warnings;
 * 4. `plugin-ids` — no plugin id resolves twice (opencode.json vs the local
 *    discovery dir; the recorded failure was a local checkout and the git spec
 *    both resolving to `plan-orchestrator-panel`).
 *
 * Read-only by construction (invariant 2): it reads files, parses, and reports.
 * It never writes, restarts or spawns anything — a check that "passed" by
 * changing the world would be worthless.
 *
 * What it cannot do: run the agent. Contract 2 is verified as far as evidence
 * allows — both sides resolve from the same file and the build row is shaped
 * like a model id. When the paths coincide and the shape holds, the panel's
 * preflight and the agent's intake read the same `models.build`.
 *
 * Pure apart from reading the injectable paths: every default resolves through
 * the same resolvers the rest of the panel uses (`launch.ts` for the matrix and
 * the agents dir, `state.ts` for plan enumeration and parsing).
 */

import { existsSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { defaultAgentsDir, defaultMatrixPath, readMatrix } from "./launch.ts"
import { listPlanSlugs, parseState } from "./state.ts"

export interface AgreementOptions {
  /** Directory holding agent definitions; defaults to the global config. */
  readonly agentsDir?: string
  /** Model matrix; defaults to the installation's file. */
  readonly matrixPath?: string
  /** The `.orchestration/` directory to audit; defaults to `~/Projects/.orchestration`. */
  readonly orchestrationDir?: string
  /** OpenCode config holding the `plugins` array; defaults to the global config. */
  readonly configPath?: string
  /** Local plugin discovery dir; defaults to `~/.config/opencode/plugins`. */
  readonly discoveryDir?: string
  /** OpenCode's npm cache, used to resolve git specs to package names; defaults to `~/.cache/opencode/npm`. */
  readonly npmCacheDir?: string
}

export type AgreementCheckId = "agent-roles" | "build-agreement" | "ledger-parse" | "plugin-ids"

export interface AgreementFinding {
  readonly check: AgreementCheckId
  readonly message: string
}

export interface SlugReport {
  readonly slug: string
  /** `pass` = zero warnings; `warnings` = the parser had to guess; `skipped` = no state.md; `unreadable` = read failed. */
  readonly status: "pass" | "warnings" | "skipped" | "unreadable"
  readonly warnings: readonly string[]
}

export interface PluginIdReport {
  /** Specs as written in the config's plugins array. */
  readonly config: readonly string[]
  /** Entry names found in the local discovery dir. */
  readonly discovery: readonly string[]
  /** Identities that resolve to more than one owner. */
  readonly duplicates: readonly { readonly id: string; readonly owners: readonly string[] }[]
}

export interface BuildAgreementReport {
  /** Matrix path the agent names, `~` expanded; undefined when it names none. */
  readonly agentMatrixPath?: string
  /** Matrix path the preflight resolves (same resolver as `launch.ts`). */
  readonly preflightMatrixPath: string
  readonly buildModel?: string
  readonly buildShape: "provider/model" | "missing" | "malformed"
}

export interface AgreementReport {
  /** True only when there are zero findings. */
  readonly ok: boolean
  readonly findings: readonly AgreementFinding[]
  /** Non-blocking observations (absent discovery dir, empty orchestration root). */
  readonly notes: readonly string[]
  readonly roles: readonly { readonly role: string; readonly found: boolean }[]
  readonly build: BuildAgreementReport
  readonly slugs: readonly SlugReport[]
  readonly plugins: PluginIdReport
}

function defaultOrchestrationDir(): string {
  return join(homedir(), "Projects", ".orchestration")
}

function defaultConfigPath(): string {
  return join(homedir(), ".config", "opencode", "opencode.json")
}

function defaultDiscoveryDir(): string {
  return join(homedir(), ".config", "opencode", "plugins")
}

function defaultNpmCacheDir(): string {
  return join(homedir(), ".cache", "opencode", "npm")
}

/**
 * Expands a leading `~` to the home directory.
 *
 * The recorded matrix drift fed `~` to `readFileSync` unexpanded; every path
 * this check compares or reads goes through here first.
 */
export function expandHome(path: string): string {
  if (path === "~") return homedir()
  if (path.startsWith("~/")) return join(homedir(), path.slice(2))
  return path
}

const ROLE_REF = /`models\.([A-Za-z][A-Za-z0-9_-]*)`/g
const MATRIX_PATH_REF = /`([^`]*orchestrator-matrix\.json)`/
const PROVIDER_MODEL = /^[^/\s]+\/[^/\s]+$/
const DISCOVERY_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/i

/** The distinct `models.<role>` references the agent names, in first-seen order. */
function namedRoles(agentText: string): string[] {
  const roles: string[] = []
  for (const match of agentText.matchAll(ROLE_REF)) {
    const role = match[1]
    if (!roles.includes(role)) roles.push(role)
  }
  return roles
}

/** The matrix file the agent names (backticked reference), or undefined. */
function namedMatrixPath(agentText: string): string | undefined {
  const match = agentText.match(MATRIX_PATH_REF)
  const path = match?.[1]?.trim()
  return path && path.length > 0 ? path : undefined
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

/** npm package name from a spec, version suffix stripped (`foo@1.2.3` -> `foo`). */
function npmNameOf(spec: string): string {
  const at = spec.startsWith("@") ? spec.indexOf("@", 1) : spec.indexOf("@")
  return at > 0 ? spec.slice(0, at) : spec
}

function isGitSpec(spec: string): boolean {
  return spec.startsWith("git+") || /^(https?|ssh|git):\/\//.test(spec) || /\.git(?:[#?].*)?$/.test(spec)
}

function isPathSpec(spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/") || spec.startsWith("file://")
}

/** Repository name from a git spec (`git+https://host/owner/repo.git` -> `repo`). */
function repoNameOf(spec: string): string | undefined {
  const withoutGit = spec.startsWith("git+") ? spec.slice("git+".length) : spec
  const withoutProtocol = withoutGit.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, "")
  const segments = withoutProtocol.split("/").filter((segment) => segment.length > 0)
  const last = segments[segments.length - 1]
  if (!last) return undefined
  return last.endsWith(".git") ? last.slice(0, -".git".length) : last
}

function packageNameOfDir(dir: string): string | undefined {
  const raw = JSON.parse(readText(join(dir, "package.json")) ?? "{}") as { name?: unknown }
  return typeof raw.name === "string" && raw.name.length > 0 ? raw.name : undefined
}

/**
 * Resolves a git spec to its package name through OpenCode's npm cache.
 *
 * OpenCode caches git installs as `npm/git-<repo>-<hash>/<timestamp>/`, where
 * the timestamp directory's `package.json` records the install root: its
 * `dependencies` map the package name to the git spec (repo name `opencode-plan-orchestrator-panel`
 * installs as package `plan-orchestrator-panel`). The package name is the identity
 * that collides with a local checkout — the recorded duplicate-discovery failure.
 * The scan is bounded and best-effort: no match means the caller falls back to
 * the repo name, and the report shows the owners so the basis is visible.
 */
function cachedPackageName(repo: string, npmCacheDir: string): string | undefined {
  let entries: ReturnType<typeof readdirSync>
  try {
    entries = readdirSync(npmCacheDir, { withFileTypes: true })
  } catch {
    return undefined
  }
  const prefix = `git-${repo}-`
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue
    const base = join(npmCacheDir, entry.name)
    let timestamps: ReturnType<typeof readdirSync>
    try {
      timestamps = readdirSync(base, { withFileTypes: true })
    } catch {
      continue
    }
    // Timestamp dirs sort by name (epoch millis); the newest install wins.
    const newest = timestamps
      .filter((item) => item.isDirectory())
      .map((item) => item.name)
      .sort()
      .reverse()
      .slice(0, 3)
    for (const stamp of newest) {
      const manifest = readJson(join(base, stamp, "package.json")) as { dependencies?: Record<string, unknown> } | undefined
      const dependencies = manifest?.dependencies
      if (dependencies === undefined || typeof dependencies !== "object") continue
      const specs = Object.entries(dependencies)
      // The install root's own entry: a git reference whose repository name
      // equals the repo being resolved. A transitive dependency listed before
      // the own entry would otherwise misattribute the package name; without a
      // verifiable candidate the caller falls back to the repo name.
      const chosen = specs.find(([, value]) => {
        if (typeof value !== "string") return false
        const looksGit =
          value.startsWith("github:") || value.startsWith("git+") || value.startsWith("git://") || value.startsWith("git@")
        return looksGit && repoNameOf(value) === repo
      })
      if (chosen) return chosen[0]
    }
  }
  return undefined
}

interface ResolvedPlugin {
  readonly packageName?: string
  readonly absolutePath?: string
}

function resolvePluginSpec(spec: string, npmCacheDir: string, configDir: string): ResolvedPlugin {
  if (isGitSpec(spec)) {
    const repo = repoNameOf(spec)
    if (!repo) return {}
    return { packageName: cachedPackageName(repo, npmCacheDir) ?? repo }
  }
  if (isPathSpec(spec)) {
    const absolute = spec.startsWith("file://") ? spec.slice("file://".length) : resolve(configDir, spec)
    return { packageName: packageNameOfDir(absolute) ?? basename(absolute), absolutePath: absolute }
  }
  return { packageName: npmNameOf(spec) }
}

interface PluginOwner {
  readonly label: string
  readonly identities: readonly string[]
}

/**
 * Builds the identity owners of both discovery surfaces.
 *
 * An owner contributes every identity that may resolve to it: the spec as
 * written, the resolved package name, and for path specs the absolute path.
 * A duplicate is an identity held by two owners — which is how the recorded
 * failure (git spec + local checkout, both package `plan-orchestrator-panel`)
 * is caught even though the specs look nothing alike.
 */
function pluginOwners(
  configPlugins: readonly unknown[],
  configPath: string,
  npmCacheDir: string,
  discoveryDir: string,
  findings: AgreementFinding[],
): { owners: PluginOwner[]; config: string[]; discovery: string[] } {
  const owners: PluginOwner[] = []
  const config: string[] = []
  const discovery: string[] = []
  const configDir = dirname(configPath)

  configPlugins.forEach((entry, index) => {
    const spec =
      typeof entry === "string"
        ? entry
        : entry !== null && typeof entry === "object" && typeof (entry as { package?: unknown }).package === "string"
          ? (entry as { package: string }).package
          : undefined
    if (spec === undefined) {
      findings.push({
        check: "plugin-ids",
        message: `plugins[${index}] is neither a string nor an object with a "package"`,
      })
      return
    }
    config.push(spec)
    const resolved = resolvePluginSpec(spec, npmCacheDir, configDir)
    const identities = new Set<string>([spec])
    if (resolved.packageName) identities.add(resolved.packageName)
    if (resolved.absolutePath) identities.add(resolved.absolutePath)
    owners.push({ label: `config plugins[${index}] "${spec}"`, identities: [...identities] })
  })

  // An absent discovery dir is noted by the caller: nothing to discover is an
  // observation (a fresh machine), not a contract violation.
  if (existsSync(discoveryDir)) {
    let entries: ReturnType<typeof readdirSync>
    try {
      entries = readdirSync(discoveryDir, { withFileTypes: true })
    } catch {
      entries = []
      findings.push({ check: "plugin-ids", message: `discovery dir not readable: ${discoveryDir}` })
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue
      const absolute = join(discoveryDir, entry.name)
      if (entry.isDirectory()) {
        discovery.push(entry.name)
        const identities = new Set<string>([absolute, entry.name])
        const packageName = packageNameOfDir(absolute)
        if (packageName) identities.add(packageName)
        owners.push({ label: `discovery ${absolute}`, identities: [...identities] })
      } else if (entry.isFile() && DISCOVERY_FILE.test(entry.name)) {
        discovery.push(entry.name)
        const base = entry.name.replace(DISCOVERY_FILE, "")
        owners.push({ label: `discovery ${absolute}`, identities: [absolute, base] })
      }
    }
  }

  return { owners, config, discovery }
}

function duplicatesOf(owners: readonly PluginOwner[]): { id: string; owners: readonly string[] }[] {
  const byIdentity = new Map<string, string[]>()
  for (const owner of owners) {
    for (const identity of new Set(owner.identities)) {
      const held = byIdentity.get(identity) ?? []
      held.push(owner.label)
      byIdentity.set(identity, held)
    }
  }
  const duplicates: { id: string; owners: readonly string[] }[] = []
  for (const [identity, labels] of byIdentity) {
    const unique = [...new Set(labels)]
    if (unique.length > 1) duplicates.push({ id: identity, owners: unique })
  }
  return duplicates.sort((left, right) => left.id.localeCompare(right.id))
}

/**
 * Runs the four contracts against the injectable paths and returns the report.
 *
 * `ok` is true only with zero findings; notes are non-blocking observations.
 * Nothing here writes, spawns or calls a service.
 */
export async function checkAgreement(options: AgreementOptions = {}): Promise<AgreementReport> {
  const findings: AgreementFinding[] = []
  const notes: string[] = []

  const agentsDir = options.agentsDir ?? defaultAgentsDir()
  const matrixPath = options.matrixPath ?? defaultMatrixPath()
  const agentFile = join(agentsDir, "orchestrator.md")
  const agentText = readText(agentFile)
  const matrix = agentText === undefined ? undefined : readMatrix(matrixPath)

  // (i) roles named by the agent exist in the matrix, and (ii) both sides read
  // the same matrix file with a provider/model build row.
  const roles: { role: string; found: boolean }[] = []
  let agentMatrixPath: string | undefined
  let buildModel: string | undefined
  let buildShape: BuildAgreementReport["buildShape"] = "missing"

  if (agentText === undefined) {
    findings.push({ check: "agent-roles", message: `orchestrator agent file not found: ${agentFile}` })
    findings.push({ check: "build-agreement", message: `orchestrator agent file not found: ${agentFile}` })
  } else {
    const namedPath = namedMatrixPath(agentText)
    agentMatrixPath = namedPath === undefined ? undefined : expandHome(namedPath)

    // A readable agent file that names no roles makes contract (i) pass
    // vacuously; say so instead of reporting a clean check.
    const named = namedRoles(agentText)
    if (named.length === 0) {
      findings.push({
        check: "agent-roles",
        message: `agent file is readable but names no roles (no backticked \`models.*\` reference in ${agentFile})`,
      })
    }

    if (matrix === undefined) {
      findings.push({ check: "agent-roles", message: `model matrix not readable: ${matrixPath}` })
      findings.push({ check: "build-agreement", message: `model matrix not readable: ${matrixPath}` })
    } else {
      for (const role of named) {
        const found = matrix.models !== undefined && Object.hasOwn(matrix.models, role)
        roles.push({ role, found })
        if (!found) {
          findings.push({
            check: "agent-roles",
            message: `agent names models.${role} but the matrix does not declare it: ${matrixPath}`,
          })
        }
      }

      const build = matrix.models?.build
      if (typeof build === "string") {
        buildModel = build
        buildShape = PROVIDER_MODEL.test(build) ? "provider/model" : "malformed"
      }
    }

    if (namedPath === undefined) {
      findings.push({
        check: "build-agreement",
        message: `agent does not name the matrix file (no backticked *orchestrator-matrix.json reference in ${agentFile})`,
      })
    } else if (matrix !== undefined && agentMatrixPath !== matrixPath) {
      findings.push({
        check: "build-agreement",
        message: `agent resolves the matrix at ${agentMatrixPath} but the preflight reads ${matrixPath}`,
      })
    }

    if (matrix !== undefined && buildShape === "missing") {
      findings.push({ check: "build-agreement", message: `matrix has no models.build row: ${matrixPath}` })
    } else if (buildShape === "malformed") {
      findings.push({
        check: "build-agreement",
        message: `models.build "${buildModel}" is not a provider/model id: ${matrixPath}`,
      })
    }
  }

  // (iii) every state.md under the orchestration root parses with zero warnings.
  const orchestrationDir = options.orchestrationDir ?? defaultOrchestrationDir()
  const slugs: SlugReport[] = []
  // Enumeration reads the conventional `<parent>/.orchestration` tree (the
  // enumerator hard-codes the directory name), so a non-default name cannot be
  // audited: enumerating the conventional tree while reading the requested one
  // mixes two trees and misattributes per-slug statuses. The guard reports it;
  // the slug loop stays off.
  if (basename(orchestrationDir) !== ".orchestration") {
    findings.push({
      check: "ledger-parse",
      message: `orchestration dir "${orchestrationDir}" is not named .orchestration — the audit would read the wrong tree`,
    })
  } else if (!existsSync(orchestrationDir)) {
    notes.push(`orchestration root absent: ${orchestrationDir} — nothing to audit`)
  } else {
    // The panel's own enumeration: helper directories (no state.md, no PLAN.md)
    // are not plans, and a slug the panel audits is a slug this check reports.
    const planSlugs = await listPlanSlugs(resolve(orchestrationDir, ".."))
    if (planSlugs.length === 0) notes.push(`no plans under ${orchestrationDir}`)
    for (const slug of planSlugs) {
      const statePath = join(orchestrationDir, slug, "state.md")
      if (!existsSync(statePath)) {
        slugs.push({ slug, status: "skipped", warnings: [] })
        continue
      }
      const text = readText(statePath)
      if (text === undefined) {
        slugs.push({ slug, status: "unreadable", warnings: [] })
        findings.push({ check: "ledger-parse", message: `${slug}: state.md is unreadable: ${statePath}` })
        continue
      }
      const warnings = parseState(text).warnings
      if (warnings.length === 0) {
        slugs.push({ slug, status: "pass", warnings: [] })
      } else {
        slugs.push({ slug, status: "warnings", warnings: [...warnings] })
        for (const warning of warnings) {
          findings.push({ check: "ledger-parse", message: `${slug}: ${warning}` })
        }
      }
    }
  }

  // (iv) no plugin id resolves twice across the config and the discovery dir.
  const configPath = options.configPath ?? defaultConfigPath()
  const discoveryDir = options.discoveryDir ?? defaultDiscoveryDir()
  const npmCacheDir = options.npmCacheDir ?? defaultNpmCacheDir()
  const configPlugins: unknown[] = []
  const configText = readText(configPath)
  if (configText === undefined) {
    findings.push({ check: "plugin-ids", message: `opencode config not readable: ${configPath}` })
  } else {
    try {
      const parsed = JSON.parse(configText) as { plugins?: unknown }
      if (parsed.plugins !== undefined && !Array.isArray(parsed.plugins)) {
        findings.push({ check: "plugin-ids", message: `plugins in ${configPath} is not an array` })
      } else if (Array.isArray(parsed.plugins)) {
        configPlugins.push(...parsed.plugins)
      }
    } catch {
      findings.push({ check: "plugin-ids", message: `opencode config not readable: ${configPath}` })
    }
  }
  if (!existsSync(discoveryDir)) {
    notes.push(`local discovery dir absent: ${discoveryDir} — nothing to discover`)
  }
  const { owners, config, discovery } = pluginOwners(configPlugins, configPath, npmCacheDir, discoveryDir, findings)
  const duplicates = duplicatesOf(owners)
  for (const duplicate of duplicates) {
    findings.push({
      check: "plugin-ids",
      message: `plugin id "${duplicate.id}" resolves twice: ${duplicate.owners.join(" + ")}`,
    })
  }

  return {
    ok: findings.length === 0,
    findings,
    notes,
    roles,
    build: { agentMatrixPath, preflightMatrixPath: matrixPath, buildModel, buildShape },
    slugs,
    plugins: { config, discovery, duplicates },
  }
}

function countBy(slugs: readonly SlugReport[], status: SlugReport["status"]): number {
  return slugs.filter((slug) => slug.status === status).length
}

function pad(label: string): string {
  return label.padEnd(17)
}

/** Human-readable report; the JSON form is the report itself. */
export function formatAgreementReport(report: AgreementReport): string {
  const lines: string[] = ["harness agreement — 4 contracts", ""]

  const missingRoles = report.roles.filter((role) => !role.found)
  if (report.roles.length === 0) {
    // Separate "could not read the input" from "read it and it names nothing":
    // the latter is a finding, not an unavailable input.
    const namesNoRoles = report.findings.some(
      (finding) => finding.check === "agent-roles" && finding.message.includes("names no roles"),
    )
    lines.push(
      `  ${pad("agent-roles")}${namesNoRoles ? "agent file readable but names no roles (see findings)" : "no roles could be read (agent file or matrix unavailable)"}`,
    )
  } else if (missingRoles.length === 0) {
    lines.push(`  ${pad("agent-roles")}${report.roles.length} role(s) named by the agent, all declared in the matrix`)
  } else {
    lines.push(
      `  ${pad("agent-roles")}${report.roles.length - missingRoles.length}/${report.roles.length} role(s) declared — missing: ${missingRoles
        .map((role) => `models.${role.role}`)
        .join(", ")}`,
    )
  }

  const build = report.build
  if (build.agentMatrixPath === undefined) {
    lines.push(`  ${pad("build-agreement")}agent names no matrix file`)
  } else if (build.agentMatrixPath === build.preflightMatrixPath) {
    lines.push(`  ${pad("build-agreement")}agent matrix == preflight matrix: ${build.preflightMatrixPath}`)
  } else {
    lines.push(`  ${pad("build-agreement")}matrix path drift:`)
    lines.push(`  ${pad("")}agent:     ${build.agentMatrixPath}`)
    lines.push(`  ${pad("")}preflight: ${build.preflightMatrixPath}`)
  }
  if (build.buildShape === "provider/model") {
    lines.push(`  ${pad("")}models.build = ${build.buildModel} (provider/model)`)
  } else if (build.buildShape === "malformed") {
    lines.push(`  ${pad("")}models.build = "${build.buildModel}" — not provider/model`)
  } else {
    lines.push(`  ${pad("")}models.build: missing`)
  }

  lines.push(
    `  ${pad("ledger-parse")}${report.slugs.length} slug(s): ${countBy(report.slugs, "pass")} pass, ${countBy(
      report.slugs,
      "warnings",
    )} with warnings, ${countBy(report.slugs, "unreadable")} unreadable, ${countBy(report.slugs, "skipped")} skipped`,
  )

  const duplicateSuffix =
    report.plugins.duplicates.length === 0
      ? "no duplicate"
      : `${report.plugins.duplicates.length} duplicate id(s): ${report.plugins.duplicates.map((entry) => entry.id).join(", ")}`
  lines.push(
    `  ${pad("plugin-ids")}${report.plugins.config.length} config + ${report.plugins.discovery.length} discovery id(s), ${duplicateSuffix}`,
  )

  if (report.findings.length > 0) {
    lines.push("")
    lines.push("findings:")
    for (const finding of report.findings) {
      lines.push(`  - ${pad(finding.check)}${finding.message}`)
    }
  }
  if (report.notes.length > 0) {
    lines.push("")
    lines.push("notes:")
    for (const note of report.notes) lines.push(`  - ${note}`)
  }

  lines.push("")
  lines.push(report.ok ? "OK — all contracts agree" : `FAIL — ${report.findings.length} finding(s)`)
  return lines.join("\n")
}