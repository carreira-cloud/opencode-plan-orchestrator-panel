/**
 * Launch preflight: the rules that decide whether a keypress may start a run.
 *
 * Every case here is a way to spend budget or open a gate by accident, so the
 * fixtures are the guard rails.
 */

import { beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agentIdFor, describeLaunch, preflight, resolvePlannotatorBinary } from "../src/core/launch.ts"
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
  "",
  "## Budget (change requires user approval)",
  "| unit | cap | used | remaining |",
  "| --- | --- | --- | --- |",
  "| subagent runs | 48 | 33 | 15 |",
].join("\n")

let dir: string
let matrixPath: string
let agentsDir: string

const plan = (markdown = MARKDOWN) => snapshotFromMarkdown("demo", markdown)

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pop-launch-"))
  matrixPath = join(dir, "matrix.json")
  agentsDir = join(dir, "agents")
  await mkdir(agentsDir, { recursive: true })
  await writeFile(
    matrixPath,
    JSON.stringify({ models: { build: "local_llm/qwen4" }, singleSlot: ["local_llm"] }),
    "utf8",
  )
})

const options = () => ({ matrixPath, agentsDir })

describe("preflight blockers", () => {
  test("blocks when the matrix is unreadable", async () => {
    const check = await preflight(plan(), undefined, { matrixPath: join(dir, "nope.json"), agentsDir })
    expect(check.ok).toBe(false)
    expect(check.blockers.join(" ")).toContain("matrix not readable")
  })

  test("blocks when the matrix has no build row", async () => {
    await writeFile(matrixPath, JSON.stringify({ models: { review: "x/y" } }), "utf8")
    expect((await preflight(plan(), undefined, options())).blockers.join(" ")).toContain("models.build")
  })

  test("blocks an agent with no definition file", async () => {
    const check = await preflight(plan(), undefined, { ...options(), agent: "orchestrator" })
    expect(check.ok).toBe(false)
    expect(check.blockers.join(" ")).toContain("no definition")
  })

  test("accepts an agent that exists", async () => {
    await writeFile(join(agentsDir, "orchestrator.md"), "# orchestrator", "utf8")
    const check = await preflight(plan(), undefined, { ...options(), agent: "orchestrator" })
    expect(check.ok).toBe(true)
    expect(check.command).toContain("--agent")
    expect(check.command).toContain("orchestrator")
  })

  test("blocks a plan with no ledger", async () => {
    const markdown = MARKDOWN.split("## Round ledger")[0]
    expect((await preflight(plan(markdown), undefined, options())).ok).toBe(false)
  })

  test("blocks a deliverable that is already approved", async () => {
    const task = plan().tasks.find((entry) => entry.id === "D1")!
    const check = await preflight(plan(), task, options())
    expect(check.ok).toBe(false)
    expect(check.blockers.join(" ")).toContain("already approved")
  })

  test("blocks a plan whose deliverables are all approved", async () => {
    const done = plan(MARKDOWN.replace("| pending |", "| APPROVED |"))
    expect((await preflight(done, undefined, options())).blockers.join(" ")).toContain("no work to resume")
  })

  test("blocks below the two-run floor", async () => {
    const thin = plan(MARKDOWN.replace("| subagent runs | 48 | 33 | 15 |", "| subagent runs | 48 | 47 | 1 |"))
    const check = await preflight(thin, undefined, options())
    expect(check.ok).toBe(false)
    expect(check.blockers.join(" ")).toContain("floor is 2")
  })

  test("blocks when the budget is unreadable rather than assuming it is fine", async () => {
    const noBudget = plan(MARKDOWN.split("## Budget")[0])
    expect((await preflight(noBudget, undefined, options())).blockers.join(" ")).toContain("not readable")
  })

  test("surfaces an open escalation without blocking, because confirming is the decision", async () => {
    const escalated = plan(`${MARKDOWN}\n\n## Open escalations\n- D2 blocked on credentials, needs a decision\n`)
    const check = await preflight(escalated, undefined, options())
    expect(check.ok).toBe(true)
    expect(check.warnings.join(" ")).toContain("escalation")
    expect(describeLaunch(escalated, undefined, check)).toContain("escalation recorded")
  })

  test("warns about a single-slot provider without blocking", async () => {
    const check = await preflight(plan(), undefined, options())
    expect(check.ok).toBe(true)
    expect(check.warnings.join(" ")).toContain("single-slot")
  })
})

describe("command and summary", () => {
  test("builds the argv with the matrix model and a title naming the deliverable", async () => {
    const task = plan().tasks.find((entry) => entry.id === "D2")!
    const check = await preflight(plan(), task, options())
    expect(check.command?.[0]).toBe("run")
    expect(check.command).toContain("--model")
    expect(check.command).toContain("local_llm/qwen4")
    expect(check.command).toContain("demo D2")
  })

  test("falls back to the CLI default only when no coordinator is installed", async () => {
    const check = await preflight(plan(), undefined, options())
    expect(check.command).not.toContain("--agent")
    expect(check.warnings.join(" ")).toContain("CLI default agent")
  })

  test("prefers an installed coordinator agent without being asked", async () => {
    await writeFile(join(agentsDir, "orchestrator.md"), "# orchestrator", "utf8")
    const check = await preflight(plan(), undefined, options())
    expect(check.ok).toBe(true)
    expect(check.agent).toBe("orchestrator")
    expect(check.command).toContain("--agent")
    expect(check.warnings.join(" ")).toContain("using the installed")
  })

  test("summarises what the operator is about to spend", async () => {
    const task = plan().tasks.find((entry) => entry.id === "D2")!
    const check = await preflight(plan(), task, options())
    const summary = describeLaunch(plan(), task, check)
    expect(summary).toContain("demo")
    expect(summary).toContain("D2")
    expect(summary).toContain("local_llm/qwen4")
    expect(summary).toContain("15 run(s)")
    expect(summary).toContain("spends real budget")
  })
})

describe("agent id resolution", () => {
  const frontmatter = (nameLine: string) => `---\n${nameLine}\nmode: primary\n---\n\n# body\n`

  test("takes the agent id from the frontmatter name, not the file stem", async () => {
    await writeFile(join(agentsDir, "orchestrator.md"), frontmatter("name: Plan Orchestrator"), "utf8")
    const check = await preflight(plan(), undefined, options())
    expect(check.ok).toBe(true)
    expect(check.agent).toBe("Plan Orchestrator")
    const command = check.command ?? []
    const at = command.indexOf("--agent")
    expect(at).toBeGreaterThan(-1)
    expect(command[at + 1]).toBe("Plan Orchestrator")
    expect(command).not.toContain("orchestrator")
  })

  test("strips wrapping double quotes from the name", async () => {
    await writeFile(join(agentsDir, "orchestrator.md"), frontmatter('name: "Plan Orchestrator"'), "utf8")
    const check = await preflight(plan(), undefined, options())
    expect(check.agent).toBe("Plan Orchestrator")
  })

  test("strips wrapping single quotes from the name", async () => {
    await writeFile(join(agentsDir, "orchestrator.md"), frontmatter("name: 'Plan Orchestrator'"), "utf8")
    const check = await preflight(plan(), undefined, options())
    expect(check.agent).toBe("Plan Orchestrator")
  })

  test("falls back to the file stem when the frontmatter names nothing", async () => {
    await writeFile(join(agentsDir, "orchestrator.md"), "---\nmode: primary\n---\n\n# body\n", "utf8")
    const check = await preflight(plan(), undefined, options())
    expect(check.ok).toBe(true)
    expect(check.agent).toBe("orchestrator")
  })

  test("never scans the markdown body: only frontmatter can name the agent", async () => {
    await writeFile(join(agentsDir, "orchestrator.md"), "# orchestrator\n\nname: Fake Name\n", "utf8")
    const check = await preflight(plan(), undefined, options())
    expect(check.agent).toBe("orchestrator")
  })

  test("an explicit selection wins over the frontmatter name", async () => {
    await writeFile(join(agentsDir, "orchestrator.md"), frontmatter("name: Plan Orchestrator"), "utf8")
    const check = await preflight(plan(), undefined, { ...options(), agent: "orchestrator" })
    expect(check.ok).toBe(true)
    expect(check.agent).toBe("orchestrator")
    expect(check.command).not.toContain("Plan Orchestrator")
  })

  test("agentIdFor reads the name, falls back to the stem, and is undefined when unreadable", async () => {
    const file = join(agentsDir, "orchestrator.md")
    expect(agentIdFor(file)).toBeUndefined()
    await writeFile(file, frontmatter("name: Plan Orchestrator"), "utf8")
    expect(agentIdFor(file)).toBe("Plan Orchestrator")
    await writeFile(file, "# orchestrator\n", "utf8")
    expect(agentIdFor(file)).toBe("orchestrator")
  })
})

describe("resolvePlannotatorBinary", () => {
  test("finds the binary on PATH", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pop-path-"))
    await writeFile(join(dir, "plannotator"), "#!/bin/sh\n", "utf8")
    expect(resolvePlannotatorBinary({ PATH: `${dir}:/usr/bin` }, [])).toBe(join(dir, "plannotator"))
  })

  test("falls back to ~/.local/bin even when PATH is short", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pop-extra-"))
    await writeFile(join(dir, "plannotator"), "#!/bin/sh\n", "utf8")
    expect(resolvePlannotatorBinary({ PATH: "/usr/bin" }, [dir])).toBe(join(dir, "plannotator"))
  })

  test("returns undefined when the CLI is absent, so the caller can fall back", () => {
    expect(resolvePlannotatorBinary({ PATH: "/nonexistent" }, ["/nonexistent"])).toBeUndefined()
  })
})
