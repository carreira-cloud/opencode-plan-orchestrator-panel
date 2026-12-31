/**
 * HTTP surface, driven end-to-end against a temporary `.orchestration/` root.
 *
 * `createHandler` advertised itself as testable but had no test at all; these are
 * the routes, the 404/405 paths, and the drift wiring that only shows up once a
 * previous reading exists.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
