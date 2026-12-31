/**
 * Resume intents: what to resume, and the prompt that resumes it.
 *
 * The panel is a reader, not a coordinator, so the intent is a note the operator
 * picks up — never an automatic run and never a write into `.orchestration/`.
 */

import { describe, expect, test, beforeEach } from "bun:test"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  annotateTarget,
  clearIntent,
  intentDir,
  listIntents,
  nextDeliverable,
  readIntent,
  resumePrompt,
  writeIntent,
} from "../src/core/resume.ts"
import { snapshotFromMarkdown } from "../src/core/state.ts"

const MARKDOWN = [
  "# Orchestration state — demo",
  "",
  "## Delivery backlog",
  "| id | goal | acceptance criteria | verification | status |",
  "| --- | --- | --- | --- | --- |",
  "| D1 | first | AC1 | `bun test` | APPROVED |",
  "| D2 | second | AC2 | `bun run lint` | pending |",
  "",
  "## Round ledger",
  "",
  "### D1 — first",
  "| round | model | verdict |",
  "| --- | --- | --- |",
  "| gate | verifier | EVIDENCE: PASS |",
].join("\n")

const plan = { ...snapshotFromMarkdown("demo", MARKDOWN, { directory: "/virtual/demo" }), stateFile: "/virtual/demo/state.md" }

beforeEach(async () => {
  process.env.XDG_STATE_HOME = await mkdtemp(join(tmpdir(), "pop-resume-"))
})

describe("nextDeliverable", () => {
  test("returns the first deliverable that is not approved", () => {
    expect(nextDeliverable(plan)?.id).toBe("D2")
  })

  test("returns undefined when everything is approved", () => {
    const done = snapshotFromMarkdown("demo", MARKDOWN.replace("| pending |", "| APPROVED |"))
    expect(nextDeliverable(done)).toBeUndefined()
  })
})

describe("resumePrompt", () => {
  test("names the plan, the ledger files and the next deliverable", () => {
    const prompt = resumePrompt(plan)
    expect(prompt).toContain("`demo`")
    expect(prompt).toContain("PLAN.md")
    expect(prompt).toContain("state.md")
    expect(prompt).toContain("D2")
    expect(prompt).toContain("1/2")
  })

  test("targets one deliverable with its recorded context", () => {
    const task = plan.tasks.find((candidate) => candidate.id === "D2")!
    const prompt = resumePrompt(plan, task)
    expect(prompt).toContain("D2")
    expect(prompt).toContain("second")
    expect(prompt).toContain("pending")
    expect(prompt).toContain("bun run lint")
    expect(prompt).toContain("AC2")
    expect(prompt).not.toContain("D1")
  })
})

describe("intent storage", () => {
  test("round-trips an intent under the plugin state directory", async () => {
    const path = await writeIntent({
      slug: "demo",
      deliverable: "D2",
      title: plan.title,
      prompt: resumePrompt(plan),
      at: 1_700_000_000_000,
    })

    expect(path.startsWith(intentDir())).toBe(true)
    expect(path).toContain("demo.json")
    // Nothing may be written into the plan directory.
    expect(path).not.toContain("/virtual/demo")

    const stored = await readIntent("demo")
    expect(stored?.deliverable).toBe("D2")
    expect(stored?.prompt).toContain("state.md")
  })

  test("lists intents newest first and clears one", async () => {
    await writeIntent({ slug: "a", title: "a", prompt: "p", at: 1 })
    await writeIntent({ slug: "b", title: "b", prompt: "p", at: 5 })

    expect((await listIntents()).map((intent) => intent.slug)).toEqual(["b", "a"])

    await clearIntent("b")
    expect((await listIntents()).map((intent) => intent.slug)).toEqual(["a"])
  })

  test("tolerates a corrupt intent file", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises")
    await mkdir(intentDir(), { recursive: true })
    await writeFile(join(intentDir(), "broken.json"), "{nope", "utf8")
    expect(await listIntents()).toEqual([])
    expect(await readIntent("broken")).toBeUndefined()
  })
})

describe("annotateTarget", () => {
  test("prefers the plan file over the ledger", () => {
    const target = annotateTarget({ ...plan, planFile: "/virtual/demo/PLAN.md" })
    expect(target).toEqual({ path: "/virtual/demo/PLAN.md", label: "PLAN.md" })
  })

  test("falls back to the ledger when no plan file was recorded", () => {
    const target = annotateTarget({ ...plan, planFile: undefined, stateFile: "/virtual/demo/state.md" })
    expect(target).toEqual({ path: "/virtual/demo/state.md", label: "state.md" })
  })

  test("returns undefined when neither file exists", () => {
    expect(annotateTarget({ ...plan, planFile: undefined, stateFile: undefined })).toBeUndefined()
  })
})
