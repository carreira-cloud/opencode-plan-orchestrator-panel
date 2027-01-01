/**
 * The /plan open flow: make the panel openable from ANY route.
 *
 * The host's `ui.panel.open` only works on the session route: the host
 * implementation reads the current route synchronously and returns `false`
 * — silently, no toast — on anything else (home, plugin routes). The slash
 * command used to call `open` unconditionally and discard the return, so on
 * home the plan picker worked but the panel never appeared.
 *
 * This module encodes the corrected flow:
 *
 * 1. read the current route; on a session route, open directly (unchanged
 *    behaviour — no session is created, nothing is awaited before `open`);
 * 2. otherwise create a session through the client and navigate to it, so
 *    the panel attaches to that session's ID;
 * 3. `navigate` is declared `void`: the SDK does not promise the route has
 *    already changed when it returns, and `open` reads the route
 *    synchronously. The host's implementation looks synchronous, but the
 *    contract does not guarantee it, so the flow waits — briefly and
 *    bounded — for the route to report the session, and toasts if it never
 *    does;
 * 4. check `open`'s return: a refusal is toasted instead of swallowed.
 *    Silent failure was the original bug; nothing may reintroduce it.
 *
 * The flow never throws: every failure path ends in a toast. The host
 * surface is injected so the whole flow is testable without the TUI runtime
 * (`bun test` never imports `src/tui.tsx`).
 */

/** Route shapes the flow branches on; mirrors the SDK `Route` union. */
export type PanelFlowRoute =
  | { readonly type: "session"; readonly sessionID: string }
  | { readonly type: "home" }
  | { readonly type: "plugin"; readonly id: string; readonly name: string }

/** The only destination the flow navigates to: a freshly created session. */
export type PanelFlowDestination = { readonly type: "session"; readonly sessionID: string }

/**
 * The host surface the flow needs. Mirrors the plugin-context paths
 * (`ui.router`, `client.session`, `ui.panel`, `ui.toast`) so the TUI can
 * wire the real context through a thin adapter and tests can fake each part.
 */
export interface PanelFlowHost {
  readonly router: {
    current(): PanelFlowRoute
    navigate(destination: PanelFlowDestination): void
  }
  readonly client: {
    readonly session: {
      create(input?: { readonly title?: string }): Promise<{ readonly id: string }>
    }
  }
  readonly panel: {
    open(name: string): boolean
  }
  readonly toast: {
    show(options: { readonly message: string }): void
  }
}

export interface PanelFlowOptions {
  /** Slot name handed to `ui.panel.open`; the panel's contribution decides whether to render. */
  readonly panelName: string
  /** Toast prefix so failures read like the rest of the plugin's. Default "plan panel". */
  readonly toastPrefix?: string
  /** How long (ms) to wait for the route to become a session after navigate. Default 1000. */
  readonly routeWaitMs?: number
  /** Route-poll interval (ms) while waiting. Default 16, about one frame. */
  readonly pollMs?: number
}

const DEFAULT_ROUTE_WAIT_MS = 1000
const DEFAULT_POLL_MS = 16

/**
 * Opens the named panel from any route, creating and navigating to a fresh
 * session when the current route is not a session, and toasting on every
 * failure path (host refusal, unsettled route, thrown error). Resolves once
 * the panel is open or the failure has been reported.
 */
export async function openPanelFromAnyRoute(host: PanelFlowHost, options: PanelFlowOptions): Promise<void> {
  const prefix = options.toastPrefix ?? "plan panel"
  const waitMs = options.routeWaitMs ?? DEFAULT_ROUTE_WAIT_MS
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS
  try {
    if (host.router.current().type !== "session") {
      // The host refuses to open the panel off a session route, so there is
      // nothing to open yet: give the panel a session to attach to first.
      const session = await host.client.session.create()
      host.router.navigate({ type: "session", sessionID: session.id })
      if ((await waitForSessionRoute(host.router, waitMs, pollMs)) === undefined) {
        host.toast.show({
          message: `${prefix}: couldn't open — route did not settle on the new session`,
        })
        return
      }
    }
    if (!host.panel.open(options.panelName)) {
      host.toast.show({ message: `${prefix}: couldn't open — host refused (route not session)` })
    }
  } catch (cause) {
    host.toast.show({ message: `${prefix}: ${cause instanceof Error ? cause.message : String(cause)}` })
  }
}

/**
 * Polls the router until it reports a session route, returning its session
 * ID, or `undefined` when the budget runs out.
 *
 * A synchronous host passes on the first check (no timer wait at all); an
 * asynchronous one gets a bounded grace period instead of racing `open`
 * against a route that has not changed yet.
 */
async function waitForSessionRoute(
  router: PanelFlowHost["router"],
  waitMs: number,
  pollMs: number,
): Promise<string | undefined> {
  const deadline = Date.now() + waitMs
  for (;;) {
    const route = router.current()
    if (route.type === "session") return route.sessionID
    if (Date.now() >= deadline) return undefined
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}
