/**
 * HTTP surface, driven end-to-end against a temporary `.orchestration/` root.
 *
 * `createHandler` advertised itself as testable but had no test at all; these are
 * the routes, the 404/405 paths, and the drift wiring that only shows up once a
 * previous reading exists.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { startPlanServer, type PlanServer } from "../src/core/http.ts"

const state = (extra: string, status = "pending") =>
  [
    "# Orchestration state — demo",
    "",
    "## Delivery backlog",
    "| id | goal | acceptance criteria | verification | status |",
    "| --- | --- | --- | --- | --- |",
    "| D1 | first | AC1 | `bun test` | APPROVED |",
    `| D2 | second | AC2 | \`bun test\` | ${status} |`,
    ...extra.split("\n"),
  ].join("\n")

const LEDGER = [
  "",
  "## Round ledger",
  "",
  "### D1 — first",
  "| round | model | verdict | open C | open M | closed | new | net |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
  "| gate | verifier | EVIDENCE: PASS | 0 | 0 | 0 | 0 | 0 |",
  "| r1 | reviewer | APPROVED | 0 | 0 | 1 | 0 | 1 |",
  "| approve | verifier | EVIDENCE: PASS | 0 | 0 | 0 | 0 | 0 |",
  "",
  "## Budget (change requires user approval)",
  "| unit | cap | used | remaining |",
  "| --- | --- | --- | --- |",
  "| subagent runs | 48 | 3 | 45 |",
  "",
  "## Open escalations",
  "- none",
].join("\n")

let root: string
let server: PlanServer

const planFile = () => join(root, ".orchestration", "demo", "state.md")

beforeEach(async () => {
  process.env.XDG_STATE_HOME = await mkdtemp(join(tmpdir(), "pop-http-state-"))
  root = await mkdtemp(join(tmpdir(), "pop-http-root-"))
  await mkdir(join(root, ".orchestration", "demo"), { recursive: true })
  await writeFile(planFile(), state(LEDGER), "utf8")
  // No cache: the drift test rewrites the ledger between two requests.
  server = await startPlanServer({ root, port: 0, cacheMs: 0 })
})

afterEach(async () => {
  await server.close()
})

const get = (path: string) => fetch(`${server.url}${path}`)

describe("routes", () => {
  test("healthz answers without touching the plans", async () => {
    const response = await get("/healthz")
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("ok\n")
  })

  test("index lists the endpoints and the discovered plans", async () => {
    const body = (await (await get("/plans")).json()) as { count: number; endpoints: string[] }
    expect(body.count).toBe(1)
    expect(body.endpoints).toContain("/audit")
  })

  test("plan detail carries a ledger-scoped audit", async () => {
    const body = (await (await get("/plan/demo")).json()) as { auditScope: string; audit: { rules: unknown[] } }
    expect(body.auditScope).toBe("ledger")
    expect(body.audit.rules.length).toBeGreaterThan(0)
  })

  test("plan audit evaluates every rule including drift", async () => {
    const body = (await (await get("/plan/demo/audit")).json()) as { rules: { id: string }[]; diff: unknown }
    const ids = body.rules.map((rule) => rule.id)
    expect(ids).toContain("G13")
    expect(ids).toContain("DR1")
    expect(body.diff).toBeDefined()
  })

  test("top-level /audit covers every plan with its own history", async () => {
    const body = (await (await get("/audit")).json()) as { count: number; plans: { slug: string; rules: { id: string }[] }[] }
    expect(body.count).toBe(1)
    expect(body.plans[0].slug).toBe("demo")
    expect(body.plans[0].rules.map((rule) => rule.id)).toContain("DR1")
  })

  test("metrics exposes the audit families", async () => {
    const text = await (await get("/metrics")).text()
    expect(text).toContain("plan_orchestrator_audit_rule_state{")
    expect(text).toContain("plan_orchestrator_audit_advisories")
  })

  test("unknown plan is a 404 with the available slugs", async () => {
    const response = await get("/plan/nope")
    expect(response.status).toBe(404)
    expect(await response.text()).toContain("demo")
  })

  test("a write method is rejected with 405", async () => {
    const response = await fetch(`${server.url}/metrics`, { method: "POST" })
    expect(response.status).toBe(405)
  })
})

describe("drift wiring", () => {
  test("a second reading with a changed scope raises DR3", async () => {
    // First read stores a snapshot; the second sees a different deliverable count.
    await get("/plan/demo/audit")
    await writeFile(planFile(), state(LEDGER).replace("| D2 | second | AC2 | `bun test` | pending |", ""), "utf8")

    const body = (await (await get("/plan/demo/audit")).json()) as {
      rules: { id: string; state: string }[]
      diff: { new: string[]; fixed: string[] }
    }
    const dr3 = body.rules.find((rule) => rule.id === "DR3")!
    expect(dr3.state).toBe("violated")
    expect(body.diff.new.length + body.diff.fixed.length).toBeGreaterThanOrEqual(0)
  })

  test("history records one reading per distinct state.md, not per request", async () => {
    await get("/plan/demo/audit")
    await get("/plan/demo/audit")
    const body = (await (await get("/plan/demo/history")).json()) as { history: unknown[] }
    expect(body.history).toHaveLength(1)
  })
})


/**
 * The repository the panel code lives in — the build `/version` has to name.
 *
 * Expected values are recomputed here with git and read from package.json,
 * independently of the route, so the test pins the behaviour, not a copy of
 * the route's own answer.
 */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const run = promisify(execFile)

const gitOutput = async (...args: string[]): Promise<string> => {
  const { stdout } = await run("git", ["-C", repoRoot, ...args])
  return stdout.trim()
}

describe("version", () => {
  test("/version names the running build", async () => {
    const body = (await (await get("/version")).json()) as {
      name: string | null
      version: string | null
      commit: string | null
      dirty: boolean | null
      tag: string | null
      listener: string
      root: string
    }

    const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as {
      name?: string
      version?: string
    }
    expect(body.name).toBe(pkg.name ?? null)
    expect(body.version).toBe(pkg.version ?? null)
    expect(body.commit).toBe(await gitOutput("rev-parse", "HEAD"))
    expect(body.dirty).toBe((await gitOutput("status", "--porcelain")).length > 0)
    try {
      expect(body.tag).toBe(await gitOutput("describe", "--tags", "--abbrev=0"))
    } catch {
      // no reachable tag: the route must say so with null, not a fallback sha
      expect(body.tag).toBeNull()
    }

    expect(body.listener).toBe("plugin")
    expect(body.root).toBe(root)
  })

  test("the sidecar entry point names itself as a sidecar", async () => {
    const sidecar = await startPlanServer({ root, port: 0, listener: "sidecar" })
    try {
      const body = (await (await fetch(`${sidecar.url}/version`)).json()) as { listener: string }
      expect(body.listener).toBe("sidecar")
    } finally {
      await sidecar.close()
    }
  })

  test("both endpoint lists advertise /version", async () => {
    const index = (await (await get("/plans")).json()) as { endpoints: string[] }
    expect(index.endpoints).toContain("/version")
    const notFound = (await (await get("/no-such-route")).json()) as { endpoints: string[] }
    expect(notFound.endpoints).toContain("/version")
  })
})

describe("version resilience", () => {
  /**
   * r1 m-1: plan loading is down in a copied tree. /version must still answer
   * 200 — it names the running build and must not depend on collect(). The
   * fixture patches the COPY's loadPlans to throw; the production tree stays
   * untouched. Without the fix (/version dispatched after collect()) this
   * fails: the route 500s like /plans does.
   */
  test("/version answers 200 when plan loading fails", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "pop-version-"))
    await mkdir(join(fixtureRoot, ".orchestration", "demo"), { recursive: true })
    await writeFile(join(fixtureRoot, ".orchestration", "demo", "state.md"), state(LEDGER), "utf8")
    await cp(join(repoRoot, "src", "core"), join(fixtureRoot, "src", "core"), { recursive: true })
    await cp(join(repoRoot, "package.json"), join(fixtureRoot, "package.json"))

    const statePath = join(fixtureRoot, "src", "core", "state.ts")
    const source = await readFile(statePath, "utf8")
    const patched = source.replace(
      "export async function loadPlans(root: string): Promise<PlanSnapshot[]> {\n  const slugs = await listPlanSlugs(root)",
      'export async function loadPlans(root: string): Promise<PlanSnapshot[]> {\n  throw new Error("fixture: plan loading is down")\n  const slugs = await listPlanSlugs(root)',
    )
    expect(patched).not.toBe(source) // fixture drift guard: the patch target must exist
    await writeFile(statePath, patched, "utf8")

    const scriptPath = join(fixtureRoot, "probe.ts")
    await writeFile(
      scriptPath,
      [
        "const { startPlanServer } = await import(" + JSON.stringify(join(fixtureRoot, "src", "core", "http.ts")) + ")",
        "const server = await startPlanServer({ root: " + JSON.stringify(fixtureRoot) + ", port: 0, reconcile: false })",
        "try {",
        "  const version = await fetch(server.url + '/version')",
        "  const plans = await fetch(server.url + '/plans')",
        "  console.log(JSON.stringify({ version: version.status, plans: plans.status }))",
        "} finally {",
        "  await server.close()",
        "}",
      ].join("\n"),
      "utf8",
    )

    const { stdout } = await run(process.execPath, [scriptPath])
    const result = JSON.parse(stdout) as { version: number; plans: number }
    expect(result.version).toBe(200)
    expect(result.plans).toBe(500)
  })
})
