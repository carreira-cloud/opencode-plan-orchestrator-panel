#!/usr/bin/env bun
/**
 * Standalone sidecar: serves the plan view, metrics and audit without OpenCode.
 *
 * The whole web path is host-independent — `http.ts` imports nothing from
 * `@opencode/plugin` — so the same code that runs inside the plugin can run as its
 * own process. That survives an OpenCode restart and lets the UI live on another
 * host, at the cost of one more thing to supervise.
 *
 *   bun bin/serve.ts [--root <dir>] [--port 9464] [--host 127.0.0.1]
 */

import { startPlanServer } from "../src/core/http.ts"
import { loadPlans, resolveOrchestrationRoot } from "../src/core/state.ts"

const USAGE = `plan-orchestrator-panel web sidecar

  bun bin/serve.ts [options]

  --root <dir>   repository that owns .orchestration/ (default: discover)
  --port <n>     listen port (default 9464)
  --host <addr>  bind address (default 127.0.0.1)
  --help         this text`

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(USAGE)
  process.exit(0)
}

const port = Number(arg("port") ?? 9464)
const host = arg("host") ?? "127.0.0.1"
const declared = arg("root")

const candidates = [declared, process.cwd()].filter((value): value is string => Boolean(value))
const root = declared ?? (await resolveOrchestrationRoot(candidates))

try {
  const server = await startPlanServer({ root, host, port, listener: "sidecar" })
  const plans = await loadPlans(root)
  console.log(`[sidecar] ${plans.length} plan(s) · ${server.url}/ · metrics ${server.url}/metrics`)

  const stop = async () => {
    await server.close()
    process.exit(0)
  }
  process.on("SIGINT", () => void stop())
  process.on("SIGTERM", () => void stop())
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`[sidecar] cannot listen on ${host}:${port}: ${message}`)
  console.error("  another instance (the plugin?) may already own that port — pick --port")
  process.exit(1)
}
