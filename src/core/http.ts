/**
 * HTTP surface for the plan orchestrator panel.
 *
 * OpenCode plugins cannot mount routes on the OpenCode API server, so this
 * starts a small independent listener (default `127.0.0.1:9464`) that exposes
 * the plan state as Prometheus metrics and JSON. It reads `.orchestration/` on
 * demand and caches the parsed result briefly, so repeated scrapes do not walk
 * the filesystem each time.
 *
 * This module deliberately imports nothing from `@opencode/plugin` so it can run
 * and be tested outside the OpenCode process.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { loadPlansNearby, resolveOrchestrationRoot, type PlanSnapshot } from "./state.ts"
import { renderMetrics } from "./metrics.ts"
import { renderPlansPage } from "./web.ts"
import { auditPlan } from "./audit.ts"
import { describeBuild, resolveProbes } from "./probes.ts"
import { defaultMatrixPath, readMatrix, type Matrix } from "./launch.ts"
import { formatReconcileLine, observeRoles, reconcile, type Observado } from "./reconcile.ts"
import type { ResolvedProbes } from "./audit.ts"
import { appendSnapshot, diffFindings, readHistory, toSnapshot } from "./history.ts"
import { LEDGER_RULES, METRIC_RULES, RULES } from "./rules/index.ts"

/** How the listener was started; `/version` names it. */
export type ListenerKind = "plugin" | "sidecar"

export interface PlanServerOptions {
  /** Candidate directories to resolve `.orchestration/` from, in priority order. Defaults to `process.cwd()`. */
  readonly starts?: readonly string[]
  /** Explicit repository root; skips the upward search when set. */
  readonly root?: string
  /** Listener port. Defaults to 9464. */
  readonly port?: number
  /** Bind address. Defaults to `127.0.0.1`; set `0.0.0.0` to allow remote scrapes. */
  readonly host?: string
  /** How long a parsed snapshot stays fresh, in milliseconds. Defaults to 1000. */
  readonly cacheMs?: number
  /** Which entry point started the listener, named by `/version`. Defaults to `"plugin"`. */
  readonly listener?: ListenerKind
  /** Set false to skip the startup matrix↔session reconcile line. Defaults to true. */
  readonly reconcile?: boolean
  /** Model matrix for the reconcile; defaults to the installation's file. */
  readonly matrixPath?: string
  /** Observation source for the reconcile; defaults to best-effort session observation. */
  readonly observe?: (matrix: Matrix | undefined) => Promise<Observado>
  /** Wall-clock budget for the startup reconcile observation, in ms. Defaults to 2000 (reconcile.ts). */
  readonly reconcileTimeoutMs?: number
}

export interface PlanServer {
  readonly url: string
  readonly port: number
  readonly close: () => Promise<void>
}

interface CacheEntry {
  readonly at: number
  readonly root: string
  readonly plans: readonly PlanSnapshot[]
}

const CACHE_MS = 1000

/**
 * The identity of the package this build runs from, read once per process.
 *
 * A copied or cached install may not carry `package.json`; the identity then
 * degrades to `null` instead of failing the route.
 */
const packageIdentity: Promise<{ name: string | null; version: string | null }> = (async () => {
  try {
    const { readFile } = await import("node:fs/promises")
    // src/core/ sits two levels below the package root, in every install shape.
    const raw = await readFile(new URL("../../package.json", import.meta.url), "utf8")
    const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown }
    return {
      name: typeof parsed.name === "string" ? parsed.name : null,
      version: typeof parsed.version === "string" ? parsed.version : null,
    }
  } catch {
    return { name: null, version: null }
  }
})()

/**
 * True when `state.md` did not change between two reads.
 *
 * The ledger is rewritten by a running orchestrator; recording a half-written file
 * as a baseline makes the next clean read look like drift.
 */
async function isStable(plan: PlanSnapshot): Promise<boolean> {
  const first = plan.contentHash
  if (!first || !plan.stateFile) return false
  try {
    const { readFile } = await import("node:fs/promises")
    const { createHash } = await import("node:crypto")
    const again = createHash("sha256").update(await readFile(plan.stateFile, "utf8")).digest("hex")
    return again === first
  } catch {
    return false
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = `${JSON.stringify(body, null, 2)}\n`
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  })
  response.end(payload)
}

function sendText(response: ServerResponse, status: number, body: string, contentType: string): void {
  response.writeHead(status, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  })
  response.end(body)
}

/**
 * Creates a request handler bound to one cache.
 *
 * Exported so tests can drive it with a fake request instead of binding a port.
 */
export function createHandler(options: PlanServerOptions = {}): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const starts = options.starts && options.starts.length > 0 ? options.starts : [process.cwd()]
  const cacheMs = options.cacheMs ?? CACHE_MS
  const listenerKind = options.listener ?? "plugin"
  let cache: CacheEntry | undefined
  let sticky: string | undefined

  const collect = async (): Promise<CacheEntry> => {
    const now = Date.now()
    if (cache && now - cache.at < cacheMs) return cache

    // A root is remembered only once it actually holds plans, so a plan started
    // after the plugin loaded still shows up on the next scrape.
    const root = options.root ?? sticky ?? (await resolveOrchestrationRoot(starts))
    const plans = await loadPlansNearby(root)
    if (plans.length > 0) sticky = root
    cache = { at: now, root, plans }
    return cache
  }

  return async (request, response) => {
    try {
      if (request.method !== "GET") {
        response.setHeader("allow", "GET")
        sendJson(response, 405, { error: "method not allowed" })
        return
      }

      const url = new URL(request.url ?? "/", "http://localhost")
      const path = url.pathname.replace(/\/+$/, "") || "/"

      if (path === "/healthz") {
        sendText(response, 200, "ok\n", "text/plain; charset=utf-8")
        return
      }

      if (path === "/version") {
        // Names the build that is actually running: package identity, the git
        // facts of the module's repository, how the listener was started, and
        // the .orchestration root the other routes serve. Dispatched BEFORE
        // collect(): naming the build must not depend on plan loading — a
        // failing loadPlans would otherwise turn this endpoint into a 500.
        // It needs the resolved orchestration root, not the plans.
        const versionRoot = options.root ?? sticky ?? (await resolveOrchestrationRoot(starts))
        const [identity, build] = await Promise.all([packageIdentity, describeBuild()])
        sendJson(response, 200, {
          name: identity.name,
          version: identity.version,
          commit: build.commit,
          dirty: build.dirty,
          tag: build.tag,
          listener: listenerKind,
          root: versionRoot,
        })
        return
      }

      const startedAt = performance.now()
      const { root, plans } = await collect()
      const elapsed = performance.now() - startedAt

      if (path === "/metrics") {
        // `?plan=slug` narrows the scrape to one plan, useful while debugging a single run.
        const filter = url.searchParams.get("plan")
        const selected = filter ? plans.filter((plan) => plan.slug === filter) : plans
        // Ledger-only rules here: a scrape must never wait on git.
        const audits = new Map(selected.map((plan) => [plan.slug, auditPlan(plan, { rules: METRIC_RULES })]))
        sendText(
          response,
          200,
          renderMetrics(selected, { durationMs: elapsed, audits }),
          "text/plain; version=0.0.4; charset=utf-8",
        )
        return
      }

      if (path === "/") {
        // A browser gets the panel's content; scripts keep using /plans.
        sendText(response, 200, renderPlansPage(plans, { root }), "text/html; charset=utf-8")
        return
      }

      if (path === "/plans") {
        sendJson(response, 200, {
          root,
          count: plans.length,
          endpoints: ["/metrics", "/audit", "/plans", "/plan/<slug>", "/plan/<slug>/tasks", "/plan/<slug>/audit", "/plan/<slug>/history", "/healthz", "/version"],
          plans: plans.map((plan) => ({
            slug: plan.slug,
            title: plan.title,
            branch: plan.branch,
            deliverables: plan.deliverables,
            approved: plan.approved,
            openEscalations: plan.escalations.length,
            updatedAt: plan.updatedAt > 0 ? new Date(plan.updatedAt).toISOString() : undefined,
          })),
        })
        return
      }

      if (path === "/audit") {
        // Ledger + history only: an all-plans audit must not spawn git per plan.
        const entries = await Promise.all(
          plans.map(async (plan) => {
            const history = await readHistory(plan.slug)
            const audit = auditPlan(plan, { rules: LEDGER_RULES, previous: history[history.length - 1] })
            return {
              slug: plan.slug,
              verdict: audit.verdict,
              rules: audit.rules,
              unknowns: audit.unknowns,
              findings: audit.findings,
            }
          }),
        )
        sendJson(response, 200, { root, count: entries.length, plans: entries })
        return
      }

      const match = /^\/plan\/([^/]+)(\/tasks|\/audit|\/history)?$/.exec(path)
      if (match) {
        const slug = decodeURIComponent(match[1])
        const plan = plans.find((candidate) => candidate.slug === slug)
        if (!plan) {
          sendJson(response, 404, { error: `unknown plan: ${slug}`, available: plans.map((candidate) => candidate.slug) })
          return
        }

        if (match[2] === "/tasks") {
          sendJson(response, 200, { slug: plan.slug, tasks: plan.tasks })
          return
        }

        if (match[2] === "/history") {
          sendJson(response, 200, { slug: plan.slug, history: await readHistory(plan.slug) })
          return
        }

        if (match[2] === "/audit") {
          // Only the probe families the catalogue actually asks for; a file-only
          // catalogue would never spawn git.
          const needs = Array.from(new Set(RULES.flatMap((rule) => rule.needs ?? []))) as ("sha" | "file")[]
          const probes = await resolveProbes(plan, { root, needs })
          const history = await readHistory(plan.slug)
          // The previous reading is what makes the drift rules anything other than `na`.
          const audit = auditPlan(plan, { probes, previous: history[history.length - 1] })
          const current = toSnapshot(plan, audit)
          const diff = diffFindings(history[history.length - 1], current)

          // A torn `state.md` parses without warnings and would otherwise be pinned
          // as the baseline forever. Re-read and only record a stable file.
          if (await isStable(plan)) {
            try {
              await appendSnapshot(plan.slug, current)
            } catch {
              // history is optional
            }
          }
          sendJson(response, 200, { ...audit, diff })
          return
        }

        // The detail read stays cheap and git-free; probe-backed rules live on
        // /audit, and the response says which scope it used.
        const audit = auditPlan(plan, { rules: METRIC_RULES })
        sendJson(response, 200, { ...plan, audit, auditScope: "ledger" })
        return
      }

      sendJson(response, 404, { error: "not found", endpoints: ["/metrics", "/audit", "/plans", "/plan/<slug>", "/plan/<slug>/tasks", "/plan/<slug>/audit", "/plan/<slug>/history", "/healthz", "/version"] })
    } catch (error) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }
}

/**
 * Starts the listener.
 *
 * Resolves to a handle; a bind failure rejects so the caller can decide whether
 * a busy port is fatal (the plugin logs and continues) or not (tests).
 */
export async function startPlanServer(options: PlanServerOptions = {}): Promise<PlanServer> {
  const host = options.host ?? "127.0.0.1"
  const port = options.port ?? 9464
  const handler = createHandler(options)

  const server: Server = createServer((request, response) => {
    // The handler already answers 500 on a thrown error; this catch is the last
    // resort for a failure while *sending* that 500 (headers already written).
    handler(request, response).catch(() => {
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json; charset=utf-8" })
        response.end(JSON.stringify({ error: "internal error" }))
        return
      }
      response.destroy()
    })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener("error", onError)
      reject(error)
    }
    server.once("error", onError)
    server.listen(port, host, () => {
      server.removeListener("error", onError)
      resolve()
    })
  })

  const address = server.address()
  const boundPort = typeof address === "object" && address ? address.port : port

  // Contract #1 (assessment 2026-12-31, alavanca 3): say at startup what the
  // matrix declares versus what is observable. Read-only, best-effort, and
  // never fatal — a failed reconcile degrades to an unknown line, like the
  // busy-port path above never breaks the host.
  if (options.reconcile !== false) {
    try {
      const matrix = readMatrix(options.matrixPath ?? defaultMatrixPath())
      const observado = options.observe ? await options.observe(matrix) : await observeRoles(matrix, { timeoutMs: options.reconcileTimeoutMs })
      console.log(`[plan-orchestrator-panel] reconcile: ${formatReconcileLine(reconcile(matrix, observado))}`)
    } catch (error) {
      console.log(`[plan-orchestrator-panel] reconcile: unknown (${error instanceof Error ? error.message : String(error)})`)
    }
  }

  return {
    url: `http://${host}:${boundPort}`,
    port: boundPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}
