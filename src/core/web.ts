/**
 * Server-rendered web view of plan state.
 *
 * The TUI panel only exists in a terminal, and OpenCode's wasm web build does not
 * load third-party plugin folders — so a web UI has to come from the plugin's own
 * listener. This renders the same data the panel shows, from the same parser and
 * the same audit, with no dependency on which client is attached.
 *
 * Ledger text is agent-written. Every interpolated value is escaped: a plan title
 * containing markup must not become markup.
 *
 * Links in the page are relative (no leading slash): the sidecar is commonly
 * mounted behind a proxy that strips a path prefix (e.g. Caddy
 * `handle_path /panel/*`), and a root-absolute href would escape the prefix
 * and land on whatever else the proxy routes to.
 */

import { auditPlan, type PlanAudit } from "./audit.ts"
import { taskCounts, type PlanSnapshot, type TaskStatus } from "./state.ts"
import { METRIC_RULES } from "./rules/index.ts"

const GLYPH: Record<TaskStatus, string> = {
  approved: "✔",
  in_progress: "◐",
  pending: "·",
  escalated: "!",
  blocked: "×",
  other: "?",
}

/** Escapes text for HTML text and attribute contexts. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function progress(approved: number, total: number): string {
  if (total <= 0) return "—"
  const ratio = Math.round((approved / total) * 100)
  return `<span class="bar"><span style="width:${ratio}%"></span></span> ${approved}/${total}`
}

function severityClass(severity: string): string {
  return severity === "C" ? "sev-c" : severity === "M" ? "sev-m" : "sev-m3"
}

function renderPlan(plan: PlanSnapshot, audit: PlanAudit): string {
  const counts = taskCounts(plan)
  const blocking = audit.findings.filter((finding) => finding.severity !== "m")
  const undecided = audit.rules.filter((rule) => rule.state === "unknown").length

  const tasks = plan.tasks
    .map(
      (task) => `<tr>
      <td class="id">${escapeHtml(task.id)}</td>
      <td class="st st-${escapeHtml(task.status)}">${GLYPH[task.status]} ${escapeHtml(task.status)}</td>
      <td>${escapeHtml(task.goal)}</td>
      <td class="mono">${escapeHtml(task.verification ?? "")}</td>
    </tr>`,
    )
    .join("")

  const findings = audit.findings
    .map(
      (finding) => `<li class="${severityClass(finding.severity)}">
        <code>${escapeHtml(finding.ruleId)}${finding.deliverable ? ` · ${escapeHtml(finding.deliverable)}` : ""} · ${escapeHtml(finding.code)}</code>
        ${escapeHtml(finding.detail)}
      </li>`,
    )
    .join("")

  const rules = audit.rules
    .filter((rule) => rule.state !== "na")
    .map(
      (rule) => `<li class="rule-${escapeHtml(rule.state)}">
        ${rule.state === "pass" ? "✔" : rule.state === "violated" ? "✗" : "?"}
        <code>${escapeHtml(rule.id)}</code> ${escapeHtml(rule.title)}
        ${rule.reason ? `<em>(${escapeHtml(rule.reason)})</em>` : ""}
        ${rule.findings.length > 0 ? `<b>+${rule.findings.length}</b>` : ""}
      </li>`,
    )
    .join("")

  const verdict = blocking.length > 0 ? "violated" : undecided > 0 ? "unknown" : "pass"

  return `<section class="plan verdict-${verdict}">
    <h2>${escapeHtml(plan.title)}</h2>
    <p class="meta">
      <code>${escapeHtml(plan.slug)}</code>
      ${plan.branch ? `· branch ${escapeHtml(plan.branch)}` : ""}
      ${plan.certified ? "· certified" : ""}
      · <span class="verdict">${verdict}</span>
      · ${progress(plan.approved, plan.deliverables)}
    </p>
    <p class="counts">pending ${counts.pending} · in progress ${counts.in_progress} · approved ${counts.approved}${
      counts.escalated > 0 ? ` · <b>escalated ${counts.escalated}</b>` : ""
    }${counts.blocked > 0 ? ` · <b>blocked ${counts.blocked}</b>` : ""}${
      undecided > 0 ? ` · ${undecided} rule(s) undecided` : ""
    }</p>
    ${tasks ? `<table><thead><tr><th>id</th><th>status</th><th>goal</th><th>verification</th></tr></thead><tbody>${tasks}</tbody></table>` : "<p class=muted>no deliverables parsed</p>"}
    <details${blocking.length > 0 ? " open" : ""}><summary>gate audit (${audit.rules.filter((r) => r.state !== "na").length} rules, ${audit.findings.length} findings)</summary>
      <ul class="rules">${rules}</ul>
      ${findings ? `<ul class="findings">${findings}</ul>` : ""}
    </details>
    <p class="links">
      <a href="plan/${encodeURIComponent(plan.slug)}/audit">audit.json</a> ·
      <a href="plan/${encodeURIComponent(plan.slug)}/tasks">tasks.json</a> ·
      <a href="plan/${encodeURIComponent(plan.slug)}/history">history.json</a>
    </p>
  </section>`
}

/** Full page: every plan, newest activity first, with its audit inline. */
export function renderPlansPage(plans: readonly PlanSnapshot[], options: { root?: string; title?: string } = {}): string {
  const sections = plans.map((plan) => renderPlan(plan, auditPlan(plan, { rules: METRIC_RULES }))).join("\n")
  const summary = plans.reduce(
    (acc, plan) => {
      const audit = auditPlan(plan, { rules: METRIC_RULES })
      const blocking = audit.findings.filter((finding) => finding.severity !== "m")
      if (blocking.length > 0) acc.violated += 1
      else if (audit.rules.some((rule) => rule.state === "unknown")) acc.unknown += 1
      else acc.pass += 1
      return acc
    },
    { pass: 0, violated: 0, unknown: 0 },
  )

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(options.title ?? "Plan orchestrator")}</title>
<style>
  :root { color-scheme: light dark; --fg:#1b1b1f; --muted:#6b6b76; --line:#d8d8e0; --ok:#1a7f37; --bad:#b3261e; --warn:#8a6100; --dim:#8a8a94 }
  @media (prefers-color-scheme: dark) { :root { --fg:#e6e6ea; --muted:#9a9aa4; --line:#33333c; --ok:#6fce8f; --bad:#f2777a; --warn:#e0b050; --dim:#7a7a86 } }
  body { font: 14px/1.45 ui-sans-serif, system-ui, sans-serif; color: var(--fg); margin: 0 auto; max-width: 62rem; padding: 1.5rem }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem } h2 { font-size: 1rem; margin: 0 0 .35rem }
  .top { color: var(--muted); margin: 0 0 1.5rem }
  .plan { border-top: 1px solid var(--line); padding: 1rem 0 }
  .meta, .counts, .links { color: var(--muted); margin: .2rem 0 }
  .verdict-pass { color: var(--ok) } .verdict-violated { color: var(--bad) } .verdict-unknown { color: var(--warn) }
  table { border-collapse: collapse; width: 100%; margin: .6rem 0 }
  th, td { text-align: left; padding: .25rem .5rem; border-bottom: 1px solid var(--line); vertical-align: top }
  th { color: var(--muted); font-weight: 600; font-size: .85rem }
  td.id, code, .mono { font-family: ui-monospace, monospace; font-size: .85rem }
  .st-approved { color: var(--ok) } .st-escalated, .st-blocked { color: var(--bad) } .st-pending, .st-other { color: var(--dim) }
  .bar { display: inline-block; width: 8rem; height: .5rem; background: var(--line); border-radius: .25rem; overflow: hidden; vertical-align: middle }
  .bar > span { display: block; height: 100%; background: var(--ok) }
  ul { margin: .3rem 0 .6rem; padding-left: 1.2rem }
  .rule-pass { color: var(--ok) } .rule-violated { color: var(--bad) } .rule-unknown { color: var(--warn) }
  .sev-c { color: var(--bad) } .sev-m { color: var(--warn) } .sev-m3 { color: var(--dim) }
  .muted { color: var(--dim) } a { color: inherit }
</style>
</head><body>
<h1>Plan orchestrator</h1>
<p class="top">
  ${plans.length} plan(s)${options.root ? ` under <code>${escapeHtml(options.root)}</code>` : ""} ·
  <span class="verdict-pass">${summary.pass} pass</span> ·
  <span class="verdict-violated">${summary.violated} violated</span> ·
  <span class="verdict-unknown">${summary.unknown} undecided</span> ·
  <a href="metrics">/metrics</a> · <a href="audit">/audit</a>
</p>
${sections || '<p class="muted">no plans under .orchestration/</p>'}
<p class="top">Audit is ledger-only here; probe-backed rules are on each plan&rsquo;s <code>audit.json</code>.</p>
</body></html>`
}
