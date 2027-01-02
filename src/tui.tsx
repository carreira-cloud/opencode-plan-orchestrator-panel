/**
 * TUI part of the plan orchestrator panel.
 *
 * Adds three surfaces:
 * - a `session.panel` contribution named `plan.overview` that renders the active
 *   plan, its progress, its deliverables and the full detail of one deliverable
 *   (including its acceptance criteria);
 * - a `plan` slash command (also in the palette) that picks a plan and opens it;
 * - a compact `home.footer.status` readout so progress is visible without
 *   opening anything.
 *
 * State is read from `.orchestration/` through `core/state.ts`, so the panel and
 * the `/metrics` endpoint always agree.
 */

import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js"
import {
  loadPlansNearby,
  phaseCounts,
  planPhase,
  resolveOrchestrationRoot,
  taskCounts,
  ORCHESTRATION_DIRNAME,
  type PhaseFilter,
  type PlanSnapshot,
  type PlanTask,
  type TaskStatus,
} from "./core/state.ts"
import { auditPlan, type PlanAudit, type Severity } from "./core/audit.ts"
import { METRIC_RULES, RULES } from "./core/rules/index.ts"
import { annotateTarget, nextDeliverable, resumePrompt, writeIntent } from "./core/resume.ts"
import { defaultMatrixPath, describeLaunch, preflight, readMatrix, resolvePlannotatorBinary } from "./core/launch.ts"
import { observeRoles, chipFrom, type Observado, type ReconcileChip } from "./core/reconcile.ts"
import { openPanelFromAnyRoute } from "./core/panel-flow.ts"
import { applyHygieneFix } from "./core/hygiene.ts"
import { spawn } from "node:child_process"
import { join } from "node:path"

/** Slot content name; also the argument of `ui.panel.open`. */
const PANEL_NAME = "plan.overview"

const GLYPH: Record<TaskStatus, string> = {
  approved: "✔",
  in_progress: "◐",
  pending: "·",
  escalated: "!",
  blocked: "×",
  other: "?",
}

const REFRESH_MS = 3000

/** Upper bounds that keep a long ledger row from pushing the panel out of view. */
const MAX_CRITERIA = 8
const MAX_CRITERIA_CHARS = 220

/**
 * The reconcile observation budget from plugin options (final r1 m-2).
 *
 * Same narrowing as the server entry: a finite positive number or nothing —
 * undefined keeps observeRoles' 2 s default, so behaviour stays byte-identical.
 */
function reconcileTimeoutMs(options: unknown): number | undefined {
  const timeout = Number((options as Record<string, unknown> | undefined)?.reconcileTimeoutMs)
  return Number.isFinite(timeout) && timeout > 0 ? timeout : undefined
}

type Colors = ReturnType<typeof palette>

/**
 * Resolves theme colours by path with fallbacks.
 *
 * Theme tokens are host-owned and may be renamed between releases, so a missing
 * token must degrade to a sane colour instead of taking the panel down.
 */
function palette(theme: unknown) {
  const at = (path: string): string | undefined => {
    let cursor: unknown = theme
    for (const key of path.split(".")) {
      if (typeof cursor !== "object" || cursor === null) return undefined
      cursor = (cursor as Record<string, unknown>)[key]
    }
    return typeof cursor === "string" ? cursor : undefined
  }

  const base = at("text.base") ?? at("text") ?? "#cdd6f4"
  return {
    text: base,
    dim: at("text.muted") ?? at("text.dim") ?? "#6c7086",
    accent: at("text.accent") ?? at("accent.base") ?? base,
    ok: at("status.success") ?? "#a6e3a1",
    warn: at("status.warning") ?? "#f9e2af",
    err: at("status.error") ?? "#f38ba8",
  }
}

function statusColor(colors: Colors, status: TaskStatus): string {
  switch (status) {
    case "approved":
      return colors.ok
    case "in_progress":
      return colors.accent
    case "escalated":
    case "blocked":
      return colors.err
    default:
      return colors.dim
  }
}

function progressBar(approved: number, total: number, width = 24): string {
  if (total <= 0) return "░".repeat(width)
  const filled = Math.min(width, Math.max(0, Math.round((approved / total) * width)))
  return "█".repeat(filled) + "░".repeat(width - filled)
}

/** Truncates so a single field cannot dominate the panel; the raw file stays one keypress away. */
function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`
}

/**
 * Splits an acceptance-criteria cell into renderable criteria.
 *
 * Table cells pack them with `; ` (the parser joins bullet lists the same way),
 * so this is presentation only: the underlying string is never reworded.
 */
function criteriaItems(value: string): string[] {
  return value
    .split(/;\s+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/**
 * Candidate directories for `.orchestration/`, most specific first.
 *
 * The TUI can be attached to a remote server, so these are best-effort local
 * guesses; the panel simply shows nothing when none of them hold plans.
 */
function locationCandidates(location: unknown): string[] {
  const ref = location as
    | { directory?: string; project?: { directory?: string; canonical?: string } }
    | undefined

  return [ref?.project?.canonical, ref?.project?.directory, ref?.directory, process.cwd()].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  )
}

async function resolveRoot(location: unknown): Promise<string> {
  return resolveOrchestrationRoot(locationCandidates(location))
}

/** Worst severity recorded for a deliverable, used for the list marker. */
function markerFor(findings: readonly { deliverable?: string; severity: Severity }[], id: string): Severity | undefined {
  const mine = findings.filter((finding) => finding.deliverable === id)
  if (mine.some((finding) => finding.severity === "C")) return "C"
  if (mine.some((finding) => finding.severity === "M")) return "M"
  return mine.length > 0 ? "m" : undefined
}

/** The deliverable list: one row per task, with the cursor row highlighted. */
function TaskList(props: {
  tasks: readonly PlanTask[]
  cursor: number
  colors: Colors
  width: number
  audit?: PlanAudit
}) {
  return (
    <box flexDirection="column">
      <For each={props.tasks}>
        {(task, index) => (
          <box flexDirection="row">
            <text fg={index() === props.cursor ? props.colors.accent : props.colors.dim}>
              {index() === props.cursor ? "› " : "  "}
            </text>
            <text fg={statusColor(props.colors, task.status)}>{`${GLYPH[task.status]} `}</text>
            <text
              fg={index() === props.cursor ? props.colors.text : props.colors.dim}
              wrapMode="none"
              truncate={true}
              width={Math.max(24, props.width - 10)}
            >
              {`${task.id}  ${task.goal}`}
            </text>
            <Show when={props.audit ? markerFor(props.audit!.findings, task.id) : undefined}>
              {(severity: Accessor<Severity>) => (
                <text fg={severity() === "m" ? props.colors.dim : props.colors.err}>
                  {severity() === "m" ? " ·" : " !"}
                </text>
              )}
            </Show>
          </box>
        )}
      </For>
    </box>
  )
}

/**
 * One deliverable in full: goal, acceptance criteria and the fields a reviewer
 * needs. Values are clipped rather than scrolled so the panel never fights the
 * host for layout.
 */
function TaskDetail(props: { task: PlanTask; colors: Colors; width: number; audit?: PlanAudit }) {
  const budget = () => Math.max(40, (props.width - 6) * 2)
  const criteria = createMemo(() => criteriaItems(props.task.acceptanceCriteria ?? ""))

  const field = (label: string, value: string | undefined) => (
    <Show when={value}>
      <box flexDirection="row">
        <text fg={props.colors.dim}>{`${label}: `}</text>
        <text fg={props.colors.text} wrapMode="word">
          {clip(value ?? "", budget())}
        </text>
      </box>
    </Show>
  )

  return (
    <box flexDirection="column" gap={0}>
      <text fg={statusColor(props.colors, props.task.status)}>
        {`${GLYPH[props.task.status]} ${props.task.id} · ${props.task.status}`}
      </text>
      <text fg={props.colors.text} wrapMode="word">
        {props.task.goal || "—"}
      </text>

      {field("builder", props.task.builder)}
      {field("stack", props.task.stack)}
      {field("deps", props.task.deps)}
      {field("skills", props.task.skills)}
      {field("artefacts", props.task.artefacts)}

      <Show
        when={criteria().length > 0}
        fallback={
          <box flexDirection="row">
            <text fg={props.colors.dim}>acceptance criteria: </text>
            <text fg={props.colors.warn}>not recorded in the backlog</text>
          </box>
        }
      >
        <text fg={props.colors.accent}>Acceptance criteria</text>
        <For each={criteria().slice(0, MAX_CRITERIA)}>
          {(item) => (
            <box flexDirection="row">
              <text fg={props.colors.dim}>{"  • "}</text>
              <text fg={props.colors.text} wrapMode="word">
                {clip(item, MAX_CRITERIA_CHARS)}
              </text>
            </box>
          )}
        </For>
        <Show when={criteria().length > MAX_CRITERIA}>
          <text fg={props.colors.dim}>{`  … ${criteria().length - MAX_CRITERIA} more`}</text>
        </Show>
      </Show>

      {field("verification", props.task.verification)}

      <Show when={(props.audit?.findings ?? []).some((finding) => finding.deliverable === props.task.id)}>
        <text fg={props.colors.warn}>Gate audit</text>
        <For each={(props.audit?.findings ?? []).filter((finding) => finding.deliverable === props.task.id)}>
          {(finding) => (
            <box flexDirection="row">
              <text fg={finding.severity === "m" ? props.colors.dim : props.colors.err}>{`  → ${finding.code}: `}</text>
              <text fg={props.colors.dim} wrapMode="word">
                {clip(finding.detail, MAX_CRITERIA_CHARS)}
              </text>
            </box>
          )}
        </For>
      </Show>

      <Show when={props.task.statusRaw && props.task.statusRaw !== props.task.status}>
        <box flexDirection="row">
          <text fg={props.colors.dim}>status as written: </text>
          <text fg={props.colors.text} wrapMode="word">
            {clip(props.task.statusRaw, budget())}
          </text>
        </box>
      </Show>
    </box>
  )
}

/** One line per applicable rule: the same table the spec describes. */
function GatesView(props: { audit: PlanAudit; colors: Colors; width: number }) {
  const glyph = (state: string) => (state === "pass" ? "✔" : state === "violated" ? "✗" : state === "unknown" ? "?" : "·")
  const tone = (state: string) =>
    state === "violated" ? props.colors.err : state === "unknown" ? props.colors.warn : props.colors.ok

  return (
    <box flexDirection="column">
      <text fg={props.colors.accent}>{"Gate audit (ledger rules)"}</text>
      <For each={props.audit.rules.filter((rule) => rule.state !== "na")}>
        {(rule) => (
          <box flexDirection="row">
            <text fg={tone(rule.state)}>{`${glyph(rule.state)} `}</text>
            <text fg={props.colors.dim}>{`${rule.id} `}</text>
            <text fg={props.colors.text} wrapMode="none" truncate={true} width={Math.max(20, props.width - 18)}>
              {rule.title}
            </text>
            <Show when={rule.reason}>
              {(reason: Accessor<string>) => <text fg={props.colors.warn}>{` (${reason()})`}</text>}
            </Show>
            <Show when={rule.reason === undefined && (rule.unknowns?.length ?? 0) > 0}>
              <text fg={props.colors.warn}>
                {` (${rule.unknowns.map((entry) => `${entry.deliverable ?? "plano"}: ${entry.reason}`).join(", ")})`}
              </text>
            </Show>
            <Show when={rule.findings.length > 0}>
              <text fg={props.colors.err}>{` +${rule.findings.length}`}</text>
            </Show>
          </box>
        )}
      </For>
      <text fg={props.colors.dim}>
        {`probe-backed rules (${RULES.filter((rule) => (rule.needs ?? []).length > 0)
          .map((rule) => rule.id)
          .join(", ")}) are reported by /plan/<slug>/audit`}
      </text>
    </box>
  )
}

/** All plans, so the panel can switch without going back to the slash command. */
function PlansView(props: {
  plans: readonly PlanSnapshot[]
  phase: PhaseFilter
  counts: Record<PhaseFilter, number>
  cursor: number
  colors: Colors
  width: number
}) {
  return (
    <box flexDirection="column">
      <text fg={props.colors.accent}>
        {`Plans · ${props.phase} · ${props.plans.length}/${props.counts.all} shown (${props.counts.open} open · ${props.counts.ongoing} ongoing · ${props.counts.closed} closed)`}
      </text>
      <Show when={props.plans.length === 0 && props.phase !== "all"}>
        <text fg={props.colors.dim}>{`no plans in "${props.phase}" — press t to cycle`}</text>
      </Show>
      <For each={props.plans}>
        {(entry, index) => (
          <box flexDirection="row">
            <text fg={index() === props.cursor ? props.colors.accent : props.colors.dim}>
              {index() === props.cursor ? "› " : "  "}
            </text>
            <text
              fg={index() === props.cursor ? props.colors.text : props.colors.dim}
              wrapMode="none"
              truncate={true}
              width={Math.max(20, props.width - 18)}
            >
              {`${entry.slug}  ${entry.approved}/${entry.deliverables}`}
            </text>
          </box>
        )}
      </For>
      <text fg={props.colors.dim}>{"↑/↓ select · return open · t filter · p back"}</text>
    </box>
  )
}

/** The panel body. Re-reads the ledger while open so a running plan updates live. */
function PlanPanel(props: { panel: PanelInput; slug: string; root: string; observado: Accessor<Observado | undefined>; onSelect: (slug: string) => void }) {
  const context = usePlugin()
  const colors = palette(context.theme)

  const [plans, setPlans] = createSignal<readonly PlanSnapshot[]>([])
  const [error, setError] = createSignal<string>()
  const [loaded, setLoaded] = createSignal(false)
  const [cursor, setCursor] = createSignal(0)
  const [detail, setDetail] = createSignal(false)
  const [gates, setGates] = createSignal(false)
  const [plansView, setPlansView] = createSignal(false)
  const [planCursor, setPlanCursor] = createSignal(0)
  /** Listing filter cycled with `t`; the detail view always shows the full ledger. */
  const [phaseFilter, setPhaseFilter] = createSignal<PhaseFilter>("all")
  /** Path of the last queued resume intent, shown while it is pending. */
  const [queued, setQueued] = createSignal<string>()
  /** Blocks a second `s` while the first is still preflighting or confirming. */
  const [launching, setLaunching] = createSignal(false)

  // Resolved once: the upward walk plus child scan is not something to redo every
  // three seconds when the panel was restored without a root.
  let cachedRoot: string | undefined
  const currentRoot = async () => {
    if (props.root) return props.root
    cachedRoot ??= await resolveRoot(context.location)
    return cachedRoot
  }

  const refresh = async () => {
    try {
      const root = await currentRoot()
      setPlans(await loadPlansNearby(root))
      setError(undefined)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoaded(true)
    }
  }

  void refresh()
  const timer = setInterval(() => void refresh(), REFRESH_MS)
  onCleanup(() => clearInterval(timer))

  /** Requested plan when it still exists, otherwise the most recently updated one. */
  const plan = createMemo(() => {
    const list = plans()
    return list.find((candidate) => candidate.slug === props.slug) ?? list[0]
  })

  /** The plan listing honours the phase filter; the detail memo above stays on the full list. */
  const visiblePlans = createMemo(() => {
    const list = plans()
    const filter = phaseFilter()
    return filter === "all" ? list : list.filter((candidate) => planPhase(candidate) === filter)
  })
  const phaseTally = createMemo(() => phaseCounts(plans()))

  const counts = createMemo(() => (plan() ? taskCounts(plan()!) : undefined))
  // Ledger-only rules: the panel must not block on git while rendering.
  const audit = createMemo(() => (plan() ? auditPlan(plan()!, { rules: METRIC_RULES }) : undefined))
  const violations = createMemo(
    () => (audit()?.findings ?? []).filter((finding) => finding.severity !== "m").length,
  )
  /** Rules that could not decide: shown dim, never red, because they are not findings. */
  const undecided = createMemo(() => (audit()?.rules ?? []).filter((rule) => rule.state === "unknown").length)
  const taskTotal = createMemo(() => plan()?.tasks.length ?? 0)
  const selected = createMemo(() => {
    const tasks = plan()?.tasks ?? []
    return tasks[Math.min(cursor(), Math.max(0, tasks.length - 1))]
  })

  // A refresh can shrink the list under the cursor; without this the highlighted
  // row disappears and the next move jumps from a stale index.
  createEffect(() => {
    const total = visiblePlans().length
    if (planCursor() > total - 1) setPlanCursor(Math.max(0, total - 1))
    const tasks = taskTotal()
    if (cursor() > tasks - 1) setCursor(Math.max(0, tasks - 1))
  })

  const move = (delta: number) => {
    // One binding, two lists: arrows move whichever list is on screen.
    if (plansView()) {
      const total = visiblePlans().length
      if (total === 0) return
      setPlanCursor((value) => Math.min(total - 1, Math.max(0, value + delta)))
      return
    }
    const total = taskTotal()
    if (total === 0) return
    setCursor((value) => Math.min(total - 1, Math.max(0, value + delta)))
  }

  const toggleDetail = () => {
    if (plansView()) {
      const target = visiblePlans()[planCursor()]
      if (!target) return
      props.onSelect(target.slug)
      setPlansView(false)
      setDetail(false)
      setCursor(0)
      return
    }
    setDetail((value) => !value)
  }

  /** Cycles the listing filter all → open → ongoing → closed → all, resetting the cursor. */
  const cyclePhase = () => {
    const cycle: readonly PhaseFilter[] = ["all", "open", "ongoing", "closed"]
    setPhaseFilter((value) => cycle[(cycle.indexOf(value) + 1) % cycle.length])
    setPlanCursor(0)
  }

  /**
   * Opens the plan in Plannotator's annotation UI by spawning the CLI.
   *
   * Dispatching the plugin's `/plannotator-annotate` command is NOT equivalent: it
   * is a prompt template that asks an agent to run the binary, so a keypress could
   * start a budget-spending turn while the panel toasts success. Spawning the
   * binary directly makes the outcome observable — and it is skipped entirely when
   * the binary is missing.
   */
  const openInPlannotator = async () => {
    const current = plansView() ? visiblePlans()[planCursor()] : plan()
    if (!current) return

    const target = annotateTarget(current)
    if (!target) {
      context.ui.toast.show({ message: "no plan file to annotate" })
      return
    }

    const binary = resolvePlannotatorBinary()
    if (!binary) {
      const path = await writeIntent({
        slug: current.slug,
        title: current.title,
        prompt: `Abre \`${target.path}\` no Plannotator (\`plannotator annotate ${target.path}\`) para eu rever o plano e acertar novos pontos.`,
        at: Date.now(),
      }).catch(() => undefined)
      context.ui.toast.show({
        message: path
          ? "Plannotator CLI not found: intent recorded"
          : "Plannotator CLI not found and the intent could not be written",
      })
      return
    }

    let child
    try {
      child = spawn(binary, ["annotate", target.path, "--title", `${current.slug} · ${target.label}`], {
        detached: true,
        stdio: "ignore",
      })
    } catch (cause) {
      context.ui.toast.show({ message: `annotate failed: ${cause instanceof Error ? cause.message : String(cause)}` })
      return
    }

    let reported = false
    child.on("error", (cause: Error) => {
      if (reported) return
      reported = true
      context.ui.toast.show({ message: `annotate failed: ${cause.message}` })
    })
    child.on("spawn", () => {
      if (reported) return
      reported = true
      context.ui.toast.show({ message: `opening ${target.label} in Plannotator` })
    })
    child.unref()
  }

  /**
   * Resumes the selected deliverable (or the plan): preflight, confirm, launch.
   *
   * The order is a safety property, not a style choice:
   * - preflight refuses on the protocol's own terms (budget floor, nothing to do);
   * - nothing is written before confirmation, so a blocked or cancelled resume
   *   leaves no intent behind for the agent to pick up later;
   * - the toast reports success only when the child actually spawned, and a failed
   *   spawn is reported instead of thrown into the host.
   */
  const resumeOrLaunch = async () => {
    if (launching()) return
    setLaunching(true)
    try {
      const current = plansView() ? visiblePlans()[planCursor()] : plan()
      if (!current) return
      // The cursor is always meaningful in the plan view: `n` highlights the next
      // deliverable precisely so `s` targets it.
      const task = plansView() ? undefined : selected()
      const prompt = resumePrompt(current, task)

      const options = context.options ?? {}
      const agent = typeof options.agent === "string" && options.agent.length > 0 ? options.agent : undefined

      let check: Awaited<ReturnType<typeof preflight>>
      try {
        check = await preflight(current, task, {
          agent,
          matrixPath: typeof options.matrixPath === "string" ? options.matrixPath : undefined,
          agentsDir: typeof options.agentsDir === "string" ? options.agentsDir : undefined,
          // final r1 m-1: the shared startup observation — real coordinator
          // signal when observable; unmapped roles never warn per launch.
          observado: props.observado(),
        })
      } catch (cause) {
        context.ui.toast.show({ message: `preflight failed: ${cause instanceof Error ? cause.message : String(cause)}` })
        return
      }

      if (!check.ok) {
        await context.ui.dialog.alert({
          title: `Cannot resume ${task?.id ?? current.slug}`,
          message: check.blockers.map((blocker) => `• ${blocker}`).join("\n"),
        })
        return
      }

      // Launching is opt-out: a deployment that must stay read-only sets allowRun=false.
      if (options.allowRun === false) {
        const path = await writeIntent({
          slug: current.slug,
          deliverable: task?.id,
          title: current.title,
          prompt,
          at: Date.now(),
        }).catch(() => undefined)
        if (!path) {
          context.ui.toast.show({ message: "resume: could not record the intent" })
          return
        }
        setQueued(path)
        context.ui.toast.show({ message: `resume queued (launch disabled): ${task?.id ?? current.slug}` })
        return
      }

      const confirmed = await context.ui.dialog.confirm({
        title: `Run ${task?.id ?? current.slug}?`,
        message: describeLaunch(current, task, check),
        label: { confirm: "Launch", cancel: "Cancel" },
      })
      if (!confirmed) return

      const path = await writeIntent({
        slug: current.slug,
        deliverable: task?.id,
        title: current.title,
        prompt,
        at: Date.now(),
      }).catch(() => undefined)
      if (path) setQueued(path)
      else context.ui.toast.show({ message: "launch: could not record the intent (continuing)" })

      let child
      try {
        child = spawn("opencode", [...(check.command ?? []), prompt], { detached: true, stdio: "ignore" })
      } catch (cause) {
        // `spawn` throws synchronously on invalid options; ENOENT arrives later as
        // an event, which is what the listener below handles.
        context.ui.toast.show({ message: `launch failed: ${cause instanceof Error ? cause.message : String(cause)}` })
        return
      }
      let reported = false

      // ENOENT arrives as an async 'error' event, never as a throw: without this
      // listener the host would crash and the operator would think it launched.
      child.on("error", (cause: Error) => {
        if (reported) return
        reported = true
        context.ui.toast.show({ message: `launch failed: ${cause.message}` })
      })
      child.on("spawn", () => {
        if (reported) return
        reported = true
        context.ui.toast.show({ message: `launched: ${task?.id ?? current.slug} on ${check.model}` })
      })
      child.unref()
    } finally {
      setLaunching(false)
    }
  }

  /** Highlights the next deliverable to run, so `s` targets the obvious one. */
  const focusNext = () => {
    const next = plan() ? nextDeliverable(plan()!) : undefined
    if (!next) return
    const index = plan()!.tasks.findIndex((task) => task.id === next.id)
    if (index >= 0) setCursor(index)
  }

  /**
   * Structural hygiene for the selected plan (`h`): TRACKING malformed backlog
   * rows are moved to the log — deliverable-shaped rows are reported, never
   * moved — and a missing PLAN.md is replaced by a generated pointer. Status
   * sync is deliberately NOT part of the keybinding — it is judgement work the
   * CLI's `--update-status` owns. All logic lives in core/hygiene.ts; this only
   * picks the target, toasts the outcome, and re-reads the ledger.
   */
  const runHygiene = async () => {
    const current = plansView() ? visiblePlans()[planCursor()] : plan()
    if (!current) return
    const root = await currentRoot()
    const result = await applyHygieneFix(join(root, ORCHESTRATION_DIRNAME, current.slug))
    const parts = [
      `${result.rowsMoved.length} row(s) moved`,
      ...(result.rowsReported.length > 0 ? [`${result.rowsReported.length} deliverable row(s) reported`] : []),
      result.planPointerCreated ? "PLAN.md pointer created" : "PLAN.md present",
      `${result.staleCandidates.length} stale candidate(s)`,
    ]
    context.ui.toast.show({
      message: `hygiene: ${parts.join(" · ")}${result.backup !== undefined ? ` (backup: ${result.backup})` : ""}`,
    })
    void refresh()
  }

  context.keymap.layer(() => ({
    // Without this the letters stay live while the prompt holds focus: typing "q"
    // in a message would close the panel.
    enabled: () => props.panel.focused,
    commands: [
      // Arrows are the primary navigation; vim keys stay for muscle memory.
      { id: "plan.panel.down", bind: "down", run: () => move(1) },
      { id: "plan.panel.up", bind: "up", run: () => move(-1) },
      { id: "plan.panel.next", bind: "j", run: () => move(1) },
      { id: "plan.panel.prev", bind: "k", run: () => move(-1) },
      { id: "plan.panel.detail.return", bind: "return", run: toggleDetail },
      { id: "plan.panel.gates", bind: "g", run: () => setGates((value) => !value) },
      { id: "plan.panel.plans", bind: "p", run: () => setPlansView((value) => !value) },
      { id: "plan.panel.cycle-filter", bind: "t", run: cyclePhase },
      { id: "plan.panel.next-deliverable", bind: "n", run: focusNext },
      {
        id: "plan.panel.resume",
        bind: "s",
        run: () => {
          resumeOrLaunch().catch((cause: unknown) =>
            context.ui.toast.show({ message: `resume failed: ${cause instanceof Error ? cause.message : String(cause)}` }),
          )
        },
      },
      {
        id: "plan.panel.annotate",
        bind: "o",
        run: () => {
          openInPlannotator().catch((cause: unknown) =>
            context.ui.toast.show({ message: `annotate failed: ${cause instanceof Error ? cause.message : String(cause)}` }),
          )
        },
      },
      {
        id: "plan.panel.hygiene",
        bind: "h",
        run: () => {
          runHygiene().catch((cause: unknown) =>
            context.ui.toast.show({ message: `hygiene failed: ${cause instanceof Error ? cause.message : String(cause)}` }),
          )
        },
      },
      { id: "plan.panel.refresh", bind: "r", run: () => void refresh() },
      { id: "plan.panel.fullscreen", bind: "f", run: () => props.panel.toggleFullscreen() },
      { id: "plan.panel.close.escape", bind: "escape", run: () => props.panel.close() },
      { id: "plan.panel.close.q", bind: "q", run: () => props.panel.close() },
    ],
  }))

  return (
    <box flexDirection="column" padding={1} gap={1}>
      <text fg={colors.accent}>
        {`PLAN ORCHESTRATOR${plan() ? ` · ${plan()!.slug}` : ""}${violations() > 0 ? ` ⚠${violations()}` : ""}`}
      </text>

      <Show when={undecided() > 0}>
        <text fg={colors.dim}>{`${undecided()} rule(s) could not decide — press g for reasons`}</text>
      </Show>

      <Show when={error()}>{(message: Accessor<string>) => <text fg={colors.err}>{`error: ${message()}`}</text>}</Show>

      <Show when={!loaded()}>
        <text fg={colors.dim}>loading…</text>
      </Show>

      <Show when={loaded() && !plan()}>
        <text fg={colors.dim}>no plans found under .orchestration/</text>
      </Show>

      <Show when={plansView() && loaded()}>
        <PlansView
          plans={visiblePlans()}
          phase={phaseFilter()}
          counts={phaseTally()}
          cursor={planCursor()}
          colors={colors}
          width={props.panel.width}
        />
      </Show>

      <Show when={plansView() ? undefined : plan()}>
        {(active: Accessor<PlanSnapshot>) => (
          <box flexDirection="column" gap={1}>
            <box flexDirection="column">
              <text fg={colors.text}>{active().title}</text>
              <text fg={progressColor(colors, active().approved, active().deliverables)}>
                {`${progressBar(active().approved, active().deliverables)}  ${active().approved}/${active().deliverables} approved`}
              </text>
              <Show when={counts()}>
                {(tally: Accessor<ReturnType<typeof taskCounts>>) => (
                  <text fg={colors.dim}>
                    {[
                      `in progress ${tally().in_progress}`,
                      `pending ${tally().pending}`,
                      tally().escalated > 0 ? `escalated ${tally().escalated}` : undefined,
                      active().escalations.length > 0 ? `escalations ${active().escalations.length}` : undefined,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </text>
                )}
              </Show>
            </box>

            <Show
              when={gates() ? audit() : undefined}
              fallback={
                <Show
                  when={detail() ? selected() : undefined}
                  fallback={
                    <TaskList
                      tasks={active().tasks}
                      cursor={cursor()}
                      colors={colors}
                      width={props.panel.width}
                      audit={audit()}
                    />
                  }
                >
                  {(task: Accessor<PlanTask>) => (
                    <TaskDetail task={task()} colors={colors} width={props.panel.width} audit={audit()} />
                  )}
                </Show>
              }
            >
              {(value: Accessor<PlanAudit>) => <GatesView audit={value()} colors={colors} width={props.panel.width} />}
            </Show>

            <Show when={queued()}>
              {(path: Accessor<string>) => <text fg={colors.warn}>{`resume queued → ${path()}`}</text>}
            </Show>

            <Show when={active().warnings.length > 0}>
              <text fg={colors.warn}>{`${active().warnings.length} parse warning(s): ${active().warnings[0]}`}</text>
            </Show>

            <text fg={colors.dim}>
              {detail()
                ? "↑/↓ other · return back · s resume/launch · o annotate · h hygiene · p plans · q close"
                : "↑/↓ move · n next · return details · s resume/launch · o annotate · g gates · h hygiene · p plans · q close"}
            </text>
          </box>
        )}
      </Show>
    </box>
  )
}

/** Green when every deliverable is approved, amber while work remains. */
function progressColor(colors: Colors, approved: number, total: number): string {
  return total > 0 && approved === total ? colors.ok : colors.warn
}

/** Footer readout: approved/total of the most recently updated plan. */
function FooterStatus() {
  const context = usePlugin()
  const colors = palette(context.theme)
  const [summary, setSummary] = createSignal<{ slug: string; approved: number; total: number; warnings: number }>()

  const refresh = async () => {
    try {
      const plans = await loadPlansNearby(await resolveRoot(context.location))
      const newest = plans[0]
      if (newest) {
        const audit = auditPlan(newest, { rules: METRIC_RULES })
        const warnings = audit.findings.filter((finding) => finding.severity !== "m").length
        setSummary({ slug: newest.slug, approved: newest.approved, total: newest.deliverables, warnings })
      }
    } catch {
      // A footer badge must never surface an error into the UI.
    }
  }

  void refresh()
  const timer = setInterval(() => void refresh(), REFRESH_MS * 5)
  onCleanup(() => clearInterval(timer))

  return (
    <Show when={summary()}>
      {(value: Accessor<{ slug: string; approved: number; total: number; warnings: number }>) => (
        <text fg={value().warnings > 0 ? colors.err : progressColor(colors, value().approved, value().total)}>
          {`PLAN ${value().approved}/${value().total}${value().warnings > 0 ? ` ⚠${value().warnings}` : ""}`}
        </text>
      )}
    </Show>
  )
}
/**
 * Footer chip: the matrix↔session reconcile of this startup (contract #1).
 *
 * Observation is best-effort: when a role cannot be observed the chip says
 * `unknown` rather than staying silent — silence would be indistinguishable
 * from "verified and clean", which is the failure class this closes.
 */
function ReconcileChip(props: { observado: Accessor<Observado | undefined> }) {
  const colors = palette(usePlugin().theme)
  const [chip, setChip] = createSignal<ReturnType<typeof chipFrom>>()
  // The shared startup observation (final r1 m-1): the chip keeps the FULL
  // unknown reporting — the narrowing to the launch dialog happens in
  // describeReconcileWarnings, never here. Undefined (pending or failed)
  // keeps the chip hidden, exactly as a failed refresh kept it before.
  createEffect(() => {
    const observado = props.observado()
    if (observado === undefined) return
    try {
      setChip(chipFrom(readMatrix(defaultMatrixPath()), observado))
    } catch {
      // A footer badge must never surface an error into the UI.
      setChip(undefined)
    }
  })
  return (
    <Show when={chip()}>
      {(value: Accessor<ReconcileChip>) => (
        <text fg={value().tone === "err" ? colors.err : value().tone === "warn" ? colors.warn : colors.ok}>
          {value().text}
        </text>
      )}
    </Show>
  )
}

export default Plugin.define({
  id: "plan-orchestrator-panel",

  setup(context) {
    const [selection, setSelection] = createSignal<{ slug: string; root: string }>({ slug: "", root: "" })

    // Contract #1, final r1 m-1: ONE startup observation, shared by the footer
    // chip and the launch dialog. The panel observed the coordinator at
    // startup; the dialog must carry that real signal instead of reporting
    // every role "not observed" on every launch. Structurally-unmapped roles
    // stay out of the per-launch warnings — the startup surfaces keep
    // reporting them in full.
    const [observation, setObservation] = createSignal<Observado | undefined>(undefined)
    void (async () => {
      try {
        const matrix = readMatrix(defaultMatrixPath())
        setObservation(await observeRoles(matrix, { timeoutMs: reconcileTimeoutMs(context.options) }))
      } catch {
        // Best-effort by construction: the chip and the dialog degrade to
        // unknown, never to a false pass.
      }
    })()

    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === PANEL_NAME}>
          <PlanPanel
            panel={panel}
            slug={selection().slug}
            root={selection().root}
            observado={observation}
            onSelect={(slug) => setSelection({ slug, root: selection().root })}
          />
        </Show>
      ),
    })

    context.ui.slot({
      append: "home.footer.status",
      render: () => <FooterStatus />,
    })

    context.ui.slot({
      append: "home.footer.status",
      render: () => <ReconcileChip observado={observation} />,
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "plan.overview.open",
          title: "Plan orchestrator: open plan panel",
          group: "Plan",
          palette: true,
          slash: { name: "plan", arguments: true },
          run: async (input) => {
            const root = await resolveRoot(context.location)
            let plans: readonly PlanSnapshot[]
            try {
              plans = await loadPlansNearby(root)
            } catch (cause) {
              context.ui.toast.show({ message: `plan panel: ${cause instanceof Error ? cause.message : cause}` })
              return
            }

            if (plans.length === 0) {
              context.ui.toast.show({ message: "plan panel: no plans under .orchestration/" })
              return
            }

            let slug = (input ?? "").trim() || selection().slug
            if (slug && !plans.some((plan) => plan.slug === slug)) slug = ""
            if (!slug && plans.length > 1) {
              const picked = await context.ui.dialog.select<string>({
                title: "Plan orchestrator",
                options: plans.map((plan) => ({
                  title: `${plan.slug} — ${plan.approved}/${plan.deliverables} approved`,
                  value: plan.slug,
                  description: plan.title,
                })),
              })
              if (!picked) return
              slug = picked
            }
            if (!slug) slug = plans[0].slug

            setSelection({ slug, root })
            // The host only opens session.panel on a session route and returns
            // false in silence otherwise; the flow creates a session when the
            // route is home/plugin and reports every failure as a toast.
            await openPanelFromAnyRoute(
              {
                router: context.ui.router,
                client: context.client,
                panel: context.ui.panel,
                toast: context.ui.toast,
              },
              { panelName: PANEL_NAME },
            )
          },
        },
      ],
    }))
  },
})
