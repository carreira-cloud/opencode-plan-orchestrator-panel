/**
 * OpenCode server part of the plan orchestrator panel.
 *
 * Starts the `/metrics` listener when the plugin loads and stops it on unload.
 * The panel itself lives in `./tui.tsx`; both read the same `.orchestration/`
 * state through `core/state.ts`.
 *
 * Configure through `opencode.json(c)`:
 *
 * ```jsonc
 * {
 *   "plugins": [
 *     { "package": "./plugins/plan-orchestrator-panel", "options": { "port": 9464 } }
 *   ]
 * }
 * ```
 */

import { Plugin } from "@opencode/plugin"
import { startPlanServer, type PlanServer } from "./core/http.ts"
import { loadPlans, resolveOrchestrationRoot } from "./core/state.ts"

export interface PluginOptions {
  /** Listener port, default 9464. */
  readonly port?: number
  /** Bind address, default `127.0.0.1`. Use `0.0.0.0` for remote Prometheus. */
  readonly host?: string
  /** Extra directory to resolve `.orchestration/` from, instead of the project directory. */
  readonly directory?: string
  /** Set to false to keep the panel but skip the HTTP listener. */
  readonly metrics?: boolean
  /** Set to false to skip the startup matrix↔session reconcile line. */
  readonly reconcile?: boolean
  /** Wall-clock budget for the startup reconcile observation, in ms. Default 2000. */
  readonly reconcileTimeoutMs?: number
}

function readOptions(raw: Record<string, unknown>): PluginOptions {
  const port = Number(raw.port)
  const reconcileTimeoutMs = Number(raw.reconcileTimeoutMs)
  return {
    port: Number.isFinite(port) && port > 0 ? port : undefined,
    host: typeof raw.host === "string" && raw.host.length > 0 ? raw.host : undefined,
    directory: typeof raw.directory === "string" && raw.directory.length > 0 ? raw.directory : undefined,
    metrics: raw.metrics === false ? false : undefined,
    reconcile: raw.reconcile === false ? false : undefined,
    reconcileTimeoutMs: Number.isFinite(reconcileTimeoutMs) && reconcileTimeoutMs > 0 ? reconcileTimeoutMs : undefined,
  }
}

/**
 * Directories to search for `.orchestration/`, most specific first.
 *
 * A plugin instance is not always loaded for the project that owns the plans: a
 * global install can report `$HOME` as its location while the workspace lives
 * below it, so the project metadata is tried before the session directory.
 */
function resolveCandidates(location: unknown, override?: string): string[] {
  const ref = location as
    | { directory?: string; project?: { directory?: string; canonical?: string } }
    | undefined

  return [override, ref?.project?.canonical, ref?.project?.directory, ref?.directory, process.cwd()].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  )
}

export default Plugin.define({
  id: "plan-orchestrator-panel",

  async setup(ctx) {
    const options = readOptions(ctx.options ?? {})
    const starts = resolveCandidates(ctx.location, options.directory)

    if (options.metrics === false) {
      console.log("[plan-orchestrator-panel] metrics listener disabled by option")
      return
    }

    let server: PlanServer | undefined
    try {
      server = await startPlanServer({ starts, port: options.port, host: options.host, listener: "plugin", reconcile: options.reconcile, reconcileTimeoutMs: options.reconcileTimeoutMs })
    } catch (error) {
      // A busy port must never break the host: the panel stays usable without metrics.
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[plan-orchestrator-panel] could not start metrics listener: ${message}`)
      return
    }

    // Log the resolved root once so "0 plans" is diagnosable from the log alone.
    const root = await resolveOrchestrationRoot(starts)
    const plans = await loadPlans(root)
    console.log(
      `[plan-orchestrator-panel] metrics at ${server.url}/metrics · root ${root} · ${plans.length} plan(s)`,
    )

    return async () => {
      await server?.close()
    }
  },
})
