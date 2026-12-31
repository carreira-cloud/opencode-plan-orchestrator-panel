/**
 * Web view: escaping first, structure second.
 *
 * The ledger is agent-written, so any value that reaches the page can carry markup.
 */

import { describe, expect, test } from "bun:test"
import { escapeHtml, renderPlansPage } from "../src/core/web.ts"
import { snapshotFromMarkdown } from "../src/core/state.ts"

const MARKDOWN = [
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
].join("\n")

describe("escapeHtml", () => {
  test("neutralises the characters that matter in text and attributes", () => {
    expect(escapeHtml('<script>alert("x")</script>')).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;",
    )
    expect(escapeHtml("a & b")).toBe("a &amp; b")
    expect(escapeHtml("it's")).toBe("it&#39;s")
  })
})

describe("renderPlansPage", () => {
  test("renders a plan with its deliverables and progress", () => {
    const html = renderPlansPage([snapshotFromMarkdown("demo", MARKDOWN)], { root: "/repo" })
    expect(html).toContain("<!doctype html>")
    expect(html).toContain("demo")
    expect(html).toContain("D1")
    expect(html).toContain("1/2")
    expect(html).toContain("/metrics")
  })

  // The sidecar is commonly mounted behind a stripping path-prefix proxy (e.g.
  // Caddy handle_path /panel/*): a root-absolute href escapes the prefix and
  // lands on a different upstream app. Relative links work at root and under
  // any prefix.
  test("emits prefix-safe relative links, never root-absolute ones", () => {
    const html = renderPlansPage([snapshotFromMarkdown("demo", MARKDOWN)], { root: "/repo" })
    expect(html).toMatch(/href="plan\//)
    expect(html).toContain('href="metrics"')
    expect(html).toContain('href="audit"')
    expect(html).not.toMatch(/href="\//)
    expect(html).not.toMatch(/src="\//)
  })

  test("escapes a hostile title and goal instead of rendering them", () => {
    const hostile = snapshotFromMarkdown(
      "demo",
      MARKDOWN.replace("| D1 | first |", "| D1 | <img src=x onerror=alert(1)> |").replace(
        "# Orchestration state — demo",
        '# Orchestration state — <script>alert("t")</script>',
      ),
    )
    const html = renderPlansPage([hostile])
    expect(html).not.toContain("<script>alert")
    expect(html).not.toContain("<img src=x")
    expect(html).toContain("&lt;script&gt;")
    expect(html).toContain("&lt;img src=x")
  })

  test("says so when there are no plans", () => {
    expect(renderPlansPage([])).toContain("no plans under .orchestration/")
  })
})
