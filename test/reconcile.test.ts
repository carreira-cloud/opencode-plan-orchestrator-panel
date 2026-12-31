/**
 * Matrix↔session reconciliation (harness contract #1, assessment 2026-12-31).
 *
 * The recorded failure this must catch: the live coordinator session runs one
 * model while the matrix's coordinator row declares another. The pure core is
 * tested with injected observations (including the recorded drift); the
 * best-effort observer is tested against a fake session API and degraded
 * service files; the startup surfaces are pinned by behaviour and by source.
 *
 * Mutation-safety: reverting `reconcile`'s drift rule, the unknown-with-reason
 * rule, the preflight warnings, the startup log line or the chip wiring fails
 * a test here.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  chipFrom,
  describeReconcileWarnings,
  formatReconcileLine,
  observeRoles,
  reconcile,
  reconcileChip,
} from "../src/core/reconcile.ts"
import { preflight } from "../src/core/launch.ts"
import { startPlanServer, type PlanServer } from "../src/core/http.ts"
import { snapshotFromMarkdown } from "../src/core/state.ts"

const BUILD_MODEL = "local_llm/qwen4-35b-a3b-ud-q4_k_m"
const COORDINATOR_MODEL = "local_llm/gemma-4-26b-a4b"
/** The matrix shape the installation actually declares (roles + one array row). */
const MATRIX = {
  models: {
    build: BUILD_MODEL,
    gate: BUILD_MODEL,
    review: "melious/glm-5.3-flash",
    final: ["melious/glm-5.3", "melious/glm-5.3-flash"],
    coordinator: COORDINATOR_MODEL,
  },
}
const PLAN_MARKDOWN = [
  "# Orchestration state — demo",
  "",
  "## Delivery backlog",
  "| id | goal | acceptance criteria | verification | status |",
  "| --- | --- | --- | --- | --- |",
  "| D1 | first | AC1 | `bun test` | APPROVED |",
  "| D2 | second | AC2 | `bun test` | pending |",
  "",
  "## Round ledger",
  "",
  "### D1 — first",
  "| round | model | verdict |",
  "| --- | --- | --- |",
  "| gate | verifier | EVIDENCE: PASS |",
  "",
  "## Budget (change requires user approval)",
  "| unit | cap | used | remaining |",
  "| --- | --- | --- | --- |",
  "| subagent runs | 48 | 33 | 15 |",
].join("\n")

let servers: Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()))
})

/** A server tracked for cleanup, listening on an ephemeral port. */
async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ server: Server; port: number }> {
  const server = createServer(handler)
  servers.push(server)
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve(typeof address === "object" && address ? address.port : 0)
    })
  })
  return { server, port }
}

/** A read-only stand-in for the OpenCode session API (`GET /api/session`). */
async function sessionApi(rows: unknown[]): Promise<{ port: number; requests: { method?: string; url?: string }[] }> {
  const requests: { method?: string; url?: string }[] = []
  const { port } = await listen((request, response) => {
    requests.push({ method: request.method, url: request.url })
    if (request.url === "/api/session") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ data: rows }))
      return
    }
    response.writeHead(404, { "content-type": "application/json" })
    response.end("{}")
  })
  return { port, requests }
}

/** Recursively lists every path under `dir`, so a read-only path can be pinned. */
async function treeOf(dir: string): Promise<string[]> {
  const entries: string[] = []
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      entries.push(path)
      if (entry.isDirectory()) await walk(path)
    }
  }
  await walk(dir)
  return entries.sort()
}

describe("reconcile (pure core)", () => {
  test("flags the recorded coordinator drift, naming role, declared and observed", () => {
    // The failure record: the session runs the build model, the matrix row
    // for the coordinator declares another.
    const report = reconcile(MATRIX, { coordinator: { model: BUILD_MODEL } })
    const finding = report.findings.find((entry) => entry.role === "coordinator")
    expect(finding).toBeDefined()
    expect(finding?.declared).toEqual([COORDINATOR_MODEL])
    expect(finding?.observed).toBe(BUILD_MODEL)
    expect(finding?.message).toContain("coordinator")
    expect(finding?.message).toContain(COORDINATOR_MODEL)
    expect(finding?.message).toContain(BUILD_MODEL)
    expect(report.roles.find((role) => role.role === "coordinator")?.status).toBe("finding")
  })
  test("matches when the observed model is one the matrix declares", () => {
    const report = reconcile(MATRIX, { coordinator: { model: COORDINATOR_MODEL } })
    expect(report.findings).toHaveLength(0)
    expect(report.roles.find((role) => role.role === "coordinator")?.status).toBe("match")
  })
  test("accepts any model of an array row, flags one outside it", () => {
    const inside = reconcile(MATRIX, { final: { model: "melious/glm-5.3" } })
    expect(inside.roles.find((role) => role.role === "final")?.status).toBe("match")
    const outside = reconcile(MATRIX, { final: { model: "local_llm/qwen4" } })
    expect(outside.findings.map((finding) => finding.role)).toContain("final")
  })
  test("reports unknown with a reason for every role that is not observable", () => {
    const report = reconcile(MATRIX)
    expect(report.findings).toHaveLength(0)
    expect(report.unknowns.length).toBeGreaterThan(0)
    for (const role of report.roles) {
      expect(role.status).toBe("unknown")
      expect(report.unknowns.find((entry) => entry.role === role.role)?.reason).toBeTruthy()
    }
    // Never a false pass: an unobserved role is unknown, and ok stays false.
    expect(report.ok).toBe(false)
  })
  test("carries the observation's own reason into the unknown", () => {
    const report = reconcile(MATRIX, { review: { reason: "session API unreachable" } })
    const unknown = report.unknowns.find((entry) => entry.role === "review")
    expect(unknown?.reason).toBe("session API unreachable")
  })
  test("a role with an empty observation is unknown, never a match", () => {
    const report = reconcile(MATRIX, { coordinator: {} })
    expect(report.roles.find((role) => role.role === "coordinator")?.status).toBe("unknown")
    expect(report.findings).toHaveLength(0)
  })
  test("degrades to unknown when a matrix row is malformed", () => {
    const report = reconcile({ models: { build: 42 } })
    expect(report.roles[0]?.status).toBe("unknown")
    expect(report.findings).toHaveLength(0)
    expect(report.ok).toBe(false)
  })
  test("is unknown when the matrix is unreadable or declares no rows", () => {
    const unreadable = reconcile(undefined)
    expect(unreadable.ok).toBe(false)
    expect(unreadable.findings).toHaveLength(0)
    expect(unreadable.unknowns.length).toBeGreaterThan(0)
    const empty = reconcile({ models: {} })
    expect(empty.ok).toBe(false)
    expect(empty.unknowns.length).toBeGreaterThan(0)
  })
  test("ok only when every declared role was observed and matched", () => {
    const allMatch = reconcile({ models: { coordinator: COORDINATOR_MODEL } }, { coordinator: { model: COORDINATOR_MODEL } })
    expect(allMatch.ok).toBe(true)
    const oneUnknown = reconcile(
      { models: { coordinator: COORDINATOR_MODEL, build: BUILD_MODEL } },
      { coordinator: { model: COORDINATOR_MODEL } },
    )
    expect(oneUnknown.ok).toBe(false)
  })
  test("does not mutate its inputs", () => {
    const matrix = structuredClone(MATRIX)
    const observado = { coordinator: { model: BUILD_MODEL } }
    const matrixBefore = structuredClone(matrix)
    const observadoBefore = structuredClone(observado)
    reconcile(matrix, observado)
    expect(matrix).toEqual(matrixBefore)
    expect(observado).toEqual(observadoBefore)
  })
})

describe("observeRoles (best-effort observation)", () => {
  const workspace = async (withOrchestrator = true): Promise<{ dir: string; agentsDir: string }> => {
    const dir = await mkdtemp(join(tmpdir(), "pop-reconcile-"))
    const agentsDir = join(dir, "agents")
    await mkdir(agentsDir, { recursive: true })
    if (withOrchestrator) {
      await writeFile(join(agentsDir, "orchestrator.md"), "---\nname: Plan Orchestrator\nmode: primary\n---\n\n# body\n", "utf8")
    }
    return { dir, agentsDir }
  }
  const serviceFile = async (dir: string, url: string, password = "s3cret-never-log"): Promise<string> => {
    const path = join(dir, "service.json")
    await writeFile(path, JSON.stringify({ url, password }), "utf8")
    return path
  }

  test("degrades to a reason when the service file is missing", async () => {
    const { dir, agentsDir } = await workspace()
    const observation = await observeRoles(MATRIX, { servicePath: join(dir, "nope.json"), agentsDir })
    const coordinator = observation["coordinator"]
    expect(coordinator?.model).toBeUndefined()
    expect(coordinator?.reason).toContain("service file")
    expect(observation["build"]?.reason).toContain("no session maps")
  })
  test("degrades to a reason when the session API is unreachable, and never leaks the password", async () => {
    const { dir, agentsDir } = await workspace()
    const servicePath = await serviceFile(dir, "http://127.0.0.1:1")
    const observation = await observeRoles(MATRIX, { servicePath, agentsDir, timeoutMs: 1500 })
    expect(observation["coordinator"]?.reason).toContain("unreachable")
    for (const entry of Object.values(observation)) {
      expect(entry?.reason ?? "").not.toContain("s3cret-never-log")
    }
  })
  test("observes the coordinator model from the session API, read-only", async () => {
    const { dir, agentsDir } = await workspace()
    const api = await sessionApi([
      { id: "ses_root", agent: "Plan Orchestrator", model: { providerID: "local_llm", id: "qwen4-35b-a3b-ud-q4_k_m" } },
      { id: "ses_child", parentID: "ses_root", agent: "Backend Architect", model: { providerID: "melious", id: "glm-5.3-flash" } },
    ])
    const servicePath = await serviceFile(dir, `http://127.0.0.1:${api.port}`)
    const before = await treeOf(dir)
    const observation = await observeRoles(MATRIX, { servicePath, agentsDir })
    const after = await treeOf(dir)
    expect(observation["coordinator"]?.model).toBe(BUILD_MODEL)
    expect(observation["build"]?.model).toBeUndefined()
    expect(api.requests).toHaveLength(1)
    expect(api.requests[0]?.method).toBe("GET")
    expect(api.requests[0]?.url).toBe("/api/session")
    // Invariant 2: the reconcile path wrote nothing.
    expect(after).toEqual(before)
  })
  test("refuses to guess when coordinator sessions disagree", async () => {
    const { dir, agentsDir } = await workspace()
    const api = await sessionApi([
      { id: "ses_a", agent: "Plan Orchestrator", model: { providerID: "local_llm", id: "gemma-4-26b-a4b" } },
      { id: "ses_b", agent: "Plan Orchestrator", model: { providerID: "local_llm", id: "qwen4-35b-a3b-ud-q4_k_m" } },
    ])
    const servicePath = await serviceFile(dir, `http://127.0.0.1:${api.port}`)
    const observation = await observeRoles(MATRIX, { servicePath, agentsDir })
    const reason = observation["coordinator"]?.reason ?? ""
    expect(observation["coordinator"]?.model).toBeUndefined()
    expect(reason).toContain("local_llm/gemma-4-26b-a4b")
    expect(reason).toContain("local_llm/qwen4-35b-a3b-ud-q4_k_m")
  })
  test("no orchestrator session is unknown with a reason, never a match", async () => {
    const { dir, agentsDir } = await workspace()
    const api = await sessionApi([
      { id: "ses_child", parentID: "ses_x", agent: "Plan Orchestrator", model: { providerID: "local_llm", id: "gemma-4-26b-a4b" } },
    ])
    const servicePath = await serviceFile(dir, `http://127.0.0.1:${api.port}`)
    const observation = await observeRoles(MATRIX, { servicePath, agentsDir })
    expect(observation["coordinator"]?.model).toBeUndefined()
    expect(observation["coordinator"]?.reason).toContain("no root session")
  })
  test("an unreadable orchestrator agent definition degrades with its reason", async () => {
    const { dir, agentsDir } = await workspace(false)
    const servicePath = await serviceFile(dir, "http://127.0.0.1:1")
    const observation = await observeRoles(MATRIX, { servicePath, agentsDir })
    expect(observation["coordinator"]?.reason).toContain("orchestrator agent")
  })
})

describe("startup surfaces", () => {
  test("formatReconcileLine names role, declared and observed for a drift", () => {
    const line = formatReconcileLine(reconcile(MATRIX, { coordinator: { model: BUILD_MODEL } }))
    expect(line).toContain("drift coordinator")
    expect(line).toContain(COORDINATOR_MODEL)
    expect(line).toContain(BUILD_MODEL)
  })
  test("describeReconcileWarnings carries findings and aggregates unknowns by reason", () => {
    const report = reconcile(MATRIX, { coordinator: { model: BUILD_MODEL } })
    const warnings = describeReconcileWarnings(report)
    expect(warnings.some((warning) => warning.includes("reconcile") && warning.includes("coordinator"))).toBe(true)
    // build/gate/review/final were not observed; they share one reason → one aggregated line.
    const unknownLines = warnings.filter((warning) => warning.includes("not observable"))
    expect(unknownLines).toHaveLength(1)
    expect(unknownLines[0]).toContain("build")
    expect(unknownLines[0]).toContain("final")
  })
  test("startPlanServer logs the reconcile line at startup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pop-reconcile-http-"))
    const matrixPath = join(dir, "matrix.json")
    await writeFile(matrixPath, JSON.stringify({ models: { coordinator: COORDINATOR_MODEL } }), "utf8")
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(" "))
    }
    let server: PlanServer | undefined
    try {
      server = await startPlanServer({
        port: 0,
        root: dir,
        matrixPath,
        observe: async () => ({ coordinator: { model: BUILD_MODEL } }),
      })
    } finally {
      console.log = original
    }
    await server?.close()
    const line = logs.find((entry) => entry.includes("reconcile:"))
    expect(line).toBeDefined()
    expect(line).toContain("drift coordinator")
    expect(line).toContain(COORDINATOR_MODEL)
    expect(line).toContain(BUILD_MODEL)
  })
  test("reconcile:false skips the startup line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pop-reconcile-off-"))
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(" "))
    }
    let server: PlanServer | undefined
    try {
      server = await startPlanServer({ port: 0, root: dir, reconcile: false })
    } finally {
      console.log = original
    }
    await server?.close()
    expect(logs.some((entry) => entry.includes("reconcile:"))).toBe(false)
  })
  test("the preflight carries reconcile warnings without blocking the launch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pop-reconcile-preflight-"))
    const matrixPath = join(dir, "matrix.json")
    const agentsDir = join(dir, "agents")
    await mkdir(agentsDir, { recursive: true })
    await writeFile(matrixPath, JSON.stringify({ models: { build: BUILD_MODEL, coordinator: COORDINATOR_MODEL } }), "utf8")
    const plan = snapshotFromMarkdown("demo", PLAN_MARKDOWN)
    const drifted = await preflight(plan, undefined, {
      matrixPath,
      agentsDir,
      observado: { build: { model: BUILD_MODEL }, coordinator: { model: BUILD_MODEL } },
    })
    expect(drifted.ok).toBe(true) // non-blocking: the launch decision is untouched
    expect(drifted.warnings.join(" ")).toContain("reconcile")
    expect(drifted.warnings.join(" ")).toContain("coordinator")
    const blind = await preflight(plan, undefined, { matrixPath, agentsDir })
    expect(blind.ok).toBe(true)
    expect(blind.warnings.join(" ")).toContain("not observable")
  })
})

describe("chip and wiring", () => {
  test("the chip names the drifting role and stays loud", () => {
    const chip = reconcileChip(reconcile(MATRIX, { coordinator: { model: BUILD_MODEL } }))
    expect(chip?.tone).toBe("err")
    expect(chip?.text).toContain("coordinator")
  })
  test("the chip never renders a pass when nothing was observable", () => {
    const chip = reconcileChip(reconcile(MATRIX))
    expect(chip).toBeDefined()
    expect(chip?.tone).not.toBe("ok")
    expect(chip?.text.toLowerCase()).toContain("unknown")
  })
  test("the chip renders ok only when every role matched, warn while partial", () => {
    const all = reconcileChip(reconcile({ models: { coordinator: COORDINATOR_MODEL } }, { coordinator: { model: COORDINATOR_MODEL } }))
    expect(all?.tone).toBe("ok")
    const partial = reconcileChip(reconcile(MATRIX, { coordinator: { model: COORDINATOR_MODEL } }))
    expect(partial?.tone).toBe("warn")
  })
  test("no report means no chip", () => {
    expect(reconcileChip(undefined)).toBeUndefined()
  })
  test("chipFrom composes the matrix and the observation into the chip", () => {
    // r1 m-1: the TUI glue as a named, behaviourally tested function.
    const all = chipFrom({ models: { coordinator: COORDINATOR_MODEL } }, { coordinator: { model: COORDINATOR_MODEL } })
    expect(all?.tone).toBe("ok")
    const drift = chipFrom(MATRIX, { coordinator: { model: BUILD_MODEL } })
    expect(drift?.tone).toBe("err")
    expect(drift?.text).toContain("coordinator")
    const blind = chipFrom(MATRIX)
    expect(blind?.tone).toBe("warn")
    expect(blind?.text.toLowerCase()).toContain("unknown")
    expect(chipFrom(undefined)?.tone).toBe("warn")
  })
  const sourceOf = async (relative: string): Promise<string> => readFile(join(import.meta.dir, "..", relative), "utf8")
  test("the startup log line is wired into http.ts", async () => {
    const source = await sourceOf("src/core/http.ts")
    expect(source).toContain("formatReconcileLine")
    expect(source).toContain("observeRoles")
    expect(source).toContain("options.reconcile !== false")
  })
  test("the plugin entry passes the reconcile option through", async () => {
    const source = await sourceOf("src/index.ts")
    expect(source).toContain("raw.reconcile === false")
    expect(source).toContain("reconcile: options.reconcile")
  })
  test("the preflight wiring is in launch.ts", async () => {
    const source = await sourceOf("src/core/launch.ts")
    expect(source).toContain("describeReconcileWarnings")
    expect(source).toContain("reconcile(matrix")
  })
  test("the TUI chip wiring is in tui.tsx", async () => {
    const source = await sourceOf("src/tui.tsx")
    // r1 m-1: pin the call shape, not just the symbol — deleting the
    // setChip(chipFrom(...)) call fails here.
    expect(source).toContain("setChip(chipFrom(")
    expect(source).toContain("<ReconcileChip />")
  })
})