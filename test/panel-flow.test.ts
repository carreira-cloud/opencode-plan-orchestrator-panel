/**
 * The /plan open flow (panel-flow): the panel must open from ANY route.
 *
 * The recorded failure this must catch: on the home route `/plan` opened the
 * picker but never the panel — the host's `ui.panel.open` refuses non-session
 * routes by returning `false` in silence, and the command discarded that
 * return. The flow is tested against a fake host that reproduces the host's
 * route-boundary refusal; every failure path must end in a toast, never in
 * silence or a throw.
 *
 * Mutation-safety: reverting the create/navigate branch (calling `open`
 * unconditionally, as the buggy command did) fails the home-route test — the
 * call-sequence, created-session and route-at-open assertions all break
 * against the host-faithful refusal. Removing the open-result check fails the
 * refusal toast test; removing the settle wait fails the async test.
 */
import { describe, expect, test } from "bun:test"
import {
  openPanelFromAnyRoute,
  type PanelFlowDestination,
  type PanelFlowHost,
  type PanelFlowRoute,
} from "../src/core/panel-flow.ts"

const PANEL = "plan.overview"

interface FakeHost {
  readonly host: PanelFlowHost
  /** Ordered log of every host interaction the flow performed. */
  readonly calls: string[]
  readonly created: string[]
  readonly navigated: PanelFlowDestination[]
  readonly opened: string[]
  readonly toasts: string[]
  /** The route the host reported at the moment `open` was called. */
  readonly routeAtOpen: PanelFlowRoute[]
}

interface FakeConfig {
  readonly initialRoute?: PanelFlowRoute
  /** ms after navigate before the route becomes the session; unset = synchronous. */
  readonly settleAfterMs?: number
  /** When true, navigate never changes the route (timeout scenario). */
  readonly neverSettle?: boolean
  readonly createFails?: Error
  /** Open result; receives the current route so tests can reproduce the host's refusal. */
  readonly open?: (route: PanelFlowRoute, name: string) => boolean
}

function fakeHost(config: FakeConfig = {}): FakeHost {
  let route: PanelFlowRoute = config.initialRoute ?? { type: "home" }
  let nextId = 1
  const state = {
    calls: [] as string[],
    created: [] as string[],
    navigated: [] as PanelFlowDestination[],
    opened: [] as string[],
    toasts: [] as string[],
    routeAtOpen: [] as PanelFlowRoute[],
  }
  const host: PanelFlowHost = {
    router: {
      current: () => route,
      navigate: (destination) => {
        state.calls.push("navigate")
        state.navigated.push(destination)
        if (config.neverSettle) return
        const settle = () => {
          route = { type: "session", sessionID: destination.sessionID }
        }
        if (config.settleAfterMs === undefined) settle()
        else setTimeout(settle, config.settleAfterMs)
      },
    },
    client: {
      session: {
        create: async () => {
          state.calls.push("create")
          if (config.createFails) throw config.createFails
          const id = `ses_${nextId++}`
          state.created.push(id)
          return { id }
        },
      },
    },
    panel: {
      open: (name) => {
        state.calls.push("open")
        state.opened.push(name)
        state.routeAtOpen.push(route)
        return config.open ? config.open(route, name) : true
      },
    },
    toast: {
      show: (options) => {
        state.calls.push("toast")
        state.toasts.push(options.message)
      },
    },
  }
  return { host, ...state }
}

describe("openPanelFromAnyRoute", () => {
  test("session route: opens directly, creates no session, navigates nowhere", async () => {
    const fake = fakeHost({ initialRoute: { type: "session", sessionID: "ses_live" } })
    await openPanelFromAnyRoute(fake.host, { panelName: PANEL })
    expect(fake.created).toEqual([])
    expect(fake.navigated).toEqual([])
    expect(fake.calls).toEqual(["open"])
    expect(fake.opened).toEqual([PANEL])
    expect(fake.routeAtOpen).toEqual([{ type: "session", sessionID: "ses_live" }])
    expect(fake.toasts).toEqual([])
  })

  test("home route: creates a session, navigates to it, then opens", async () => {
    const fake = fakeHost({
      initialRoute: { type: "home" },
      // Host-faithful: open only succeeds on a session route. Reverting the
      // create/navigate branch makes open() refuse here and the assertions
      // below fail — a test that passes without the fix is worthless.
      open: (route) => route.type === "session",
    })
    await openPanelFromAnyRoute(fake.host, { panelName: PANEL })
    expect(fake.calls).toEqual(["create", "navigate", "open"])
    expect(fake.created).toHaveLength(1)
    expect(fake.navigated).toEqual([{ type: "session", sessionID: fake.created[0] }])
    expect(fake.opened).toEqual([PANEL])
    expect(fake.routeAtOpen.map((r) => r.type)).toEqual(["session"])
    expect(fake.toasts).toEqual([])
  })

  test("plugin route: same treatment as home", async () => {
    const fake = fakeHost({
      initialRoute: { type: "plugin", id: "some-plugin", name: "Some" },
      open: (route) => route.type === "session",
    })
    await openPanelFromAnyRoute(fake.host, { panelName: PANEL })
    expect(fake.calls).toEqual(["create", "navigate", "open"])
    expect(fake.toasts).toEqual([])
  })

  test("open returning false: toasts the refusal, never fails silently", async () => {
    const fake = fakeHost({
      initialRoute: { type: "session", sessionID: "ses_live" },
      open: () => false,
    })
    await expect(openPanelFromAnyRoute(fake.host, { panelName: PANEL })).resolves.toBeUndefined()
    expect(fake.toasts).toEqual(["plan panel: couldn't open — host refused (route not session)"])
  })

  test("async router: waits for the route to settle before opening", async () => {
    const fake = fakeHost({
      initialRoute: { type: "home" },
      settleAfterMs: 10,
      open: (route) => route.type === "session",
    })
    await openPanelFromAnyRoute(fake.host, { panelName: PANEL, pollMs: 2 })
    expect(fake.opened).toEqual([PANEL])
    expect(fake.routeAtOpen.map((r) => r.type)).toEqual(["session"])
    expect(fake.toasts).toEqual([])
  })

  test("route never settles: toasts and does not open", async () => {
    const fake = fakeHost({ initialRoute: { type: "home" }, neverSettle: true })
    await openPanelFromAnyRoute(fake.host, { panelName: PANEL, routeWaitMs: 20, pollMs: 5 })
    expect(fake.opened).toEqual([])
    expect(fake.toasts).toEqual(["plan panel: couldn't open — route did not settle on the new session"])
  })

  test("session creation failure: toasts the error, opens nothing", async () => {
    const fake = fakeHost({ initialRoute: { type: "home" }, createFails: new Error("server on fire") })
    await expect(openPanelFromAnyRoute(fake.host, { panelName: PANEL })).resolves.toBeUndefined()
    expect(fake.navigated).toEqual([])
    expect(fake.opened).toEqual([])
    expect(fake.toasts).toEqual(["plan panel: server on fire"])
  })
})
