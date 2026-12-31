/**
 * The agreement check: four contracts that today have no checker.
 *
 * Every fixture here is a mutation of one contract element, so each test pins
 * one way the harness can drift (a role the matrix dropped, an agent naming a
 * different matrix file, a ledger the parser has to guess at, a plugin id that
 * resolves twice). Nothing greps the source: the check is exercised only through
 * its public API on throwaway fixtures.
 */

import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { checkAgreement, expandHome, formatAgreementReport, type AgreementOptions } from "../src/core/agreement.ts"

const CLEAN_STATE = [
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

const DIRTY_STATE = [
  "# Orchestration state — demo",
  "",
  "## Delivery backlog",
  "| id | goal | acceptance criteria | verification | status |",
  "| --- | --- | --- | --- | --- |",
  "| D1 | first | AC1 | `bun test | extra` | pending |",
  "",
  "## Budget (change requires user approval)",
  "| unit | cap | used | remaining |",
  "| --- | --- | --- | --- |",
  "| subagent runs | 48 | 33 | 15 |",
].join("\n")

const DEFAULT_MODELS: Record<string, unknown> = {
  build: "local_llm/qwen4",
  gate: "local_llm/qwen4",
  review: "melious/glm-5.3-flash",
  final: ["melious/glm-5.3"],
  coordinator: "local_llm/gemma",
}

const BASE_PLUGINS: readonly unknown[] = [
  "opencode-rag-plugin@latest",
  "context-mode",
  "git+https://github.com/carreira-cloud/opencode-eval-ops.git",
  { package: "@plannotator/opencode", options: { workflow: "plan-agent" } },
]

const agentMarkdown = (matrixPath: string): string =>
  [
    "# orchestrator",
    "",
    `The matrix lives in \`${matrixPath}\` (injected into the session as configuration).`,
    "",
    "| Role | Resolved from |",
    "| --- | --- |",
    "| Build + tests | `models.build` |",
    "| Build gate evidence | `models.gate` |",
    "| Per-deliverable review | `models.review` |",
    "| Final review | `models.final` (array) |",
    "| Coordinator | `models.coordinator` |",
    "",
    "The panel's launch preflight reads `models.build` from the same file.",
  ].join("\n")

interface Fixture {
  readonly dir: string
  readonly options: AgreementOptions
  readonly matrixPath: string
  readonly agentFile: string
  readonly orchestrationDir: string
  readonly configPath: string
  readonly discoveryDir: string
  readonly npmCacheDir: string
}

async function writeCachedPackage(npmCacheDir: string, repo: string, packageName: string): Promise<void> {
  // Mirrors OpenCode's git-install cache: npm/git-<repo>-<hash>/<timestamp>/package.json
  // whose dependencies map the package name to the git spec.
  const tsDir = join(npmCacheDir, `git-${repo}-deadbeef`, "1700000000000")
  await mkdir(tsDir, { recursive: true })
  await writeFile(
    join(tsDir, "package.json"),
    JSON.stringify({ dependencies: { [packageName]: `github:carreira-cloud/${repo}` } }),
    "utf8",
  )
}

async function makeFixture(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "pop-agreement-"))
  const agentsDir = join(dir, "agents")
  const orchestrationDir = join(dir, "projects", ".orchestration")
  const configPath = join(dir, "config", "opencode.json")
  const discoveryDir = join(dir, "plugins")
  const npmCacheDir = join(dir, "npm-cache")
  // The agent names its matrix by the harness convention: a backticked path
  // ending in orchestrator-matrix.json (as ~/.config/opencode/agents/orchestrator.md does).
  const matrixPath = join(dir, "config", "orchestrator-matrix.json")

  await mkdir(agentsDir, { recursive: true })
  await mkdir(join(orchestrationDir, "clean"), { recursive: true })
  // A helper directory carries no state and no plan: not a plan, not audited.
  await mkdir(join(orchestrationDir, "helper"), { recursive: true })
  await mkdir(join(orchestrationDir, "plan-only"), { recursive: true })
  await mkdir(dirname(configPath), { recursive: true })
  await mkdir(discoveryDir, { recursive: true })

  await writeFile(matrixPath, JSON.stringify({ models: DEFAULT_MODELS, singleSlot: ["local_llm"] }), "utf8")
  await writeFile(join(agentsDir, "orchestrator.md"), agentMarkdown(matrixPath), "utf8")
  await writeFile(join(orchestrationDir, "clean", "state.md"), CLEAN_STATE, "utf8")
  await writeFile(join(orchestrationDir, "helper", "agent-commit.sh"), "#!/bin/sh\n", "utf8")
  await writeFile(join(orchestrationDir, "plan-only", "PLAN.md"), "# Plan only\n", "utf8")
  await writeFile(configPath, JSON.stringify({ plugins: BASE_PLUGINS }), "utf8")
  await writeFile(join(discoveryDir, "rtk.ts"), "// hook\n", "utf8")
  await writeFile(join(discoveryDir, "notifications.js"), "// hook\n", "utf8")
  await writeFile(join(discoveryDir, "graphrag-quirk-mirror.ts"), "// hook\n", "utf8")
  await writeCachedPackage(npmCacheDir, "opencode-eval-ops", "opencode-eval-ops")

  return {
    dir,
    options: { agentsDir, matrixPath, orchestrationDir, configPath, discoveryDir, npmCacheDir },
    matrixPath,
    agentFile: join(agentsDir, "orchestrator.md"),
    orchestrationDir,
    configPath,
    discoveryDir,
    npmCacheDir,
  }
}

describe("agreement — happy path", () => {
  test("reports ok when every contract holds", async () => {
    const fixture = await makeFixture()
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(true)
    expect(report.findings).toEqual([])
    expect(report.roles.map((entry) => entry.role).sort()).toEqual(["build", "coordinator", "final", "gate", "review"])
    expect(report.roles.every((entry) => entry.found)).toBe(true)
    expect(report.build.buildShape).toBe("provider/model")
    expect(report.build.agentMatrixPath).toBe(fixture.matrixPath)
    expect(report.build.preflightMatrixPath).toBe(fixture.matrixPath)
    expect(report.build.buildModel).toBe("local_llm/qwen4")
    expect(report.slugs.map((entry) => [entry.slug, entry.status])).toEqual([
      ["clean", "pass"],
      ["plan-only", "skipped"],
    ])
    expect(report.plugins.duplicates).toEqual([])
  })

  test("is deterministic across runs", async () => {
    const fixture = await makeFixture()
    const first = await checkAgreement(fixture.options)
    const second = await checkAgreement(fixture.options)
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
  })
})

describe("agent roles (i)", () => {
  test("flags a role the matrix does not declare", async () => {
    const fixture = await makeFixture()
    const { review: _review, ...rest } = DEFAULT_MODELS
    await writeFile(fixture.matrixPath, JSON.stringify({ models: rest }), "utf8")
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(false)
    const finding = report.findings.find((entry) => entry.check === "agent-roles")
    expect(finding?.message).toContain("models.review")
    expect(report.roles.find((entry) => entry.role === "review")?.found).toBe(false)
  })

  test("names each missing role in its own finding", async () => {
    const fixture = await makeFixture()
    const { review: _review, gate: _gate, ...rest } = DEFAULT_MODELS
    await writeFile(fixture.matrixPath, JSON.stringify({ models: rest }), "utf8")
    const report = await checkAgreement(fixture.options)
    const messages = report.findings.filter((entry) => entry.check === "agent-roles").map((entry) => entry.message)
    expect(messages.some((message) => message.includes("models.review"))).toBe(true)
    expect(messages.some((message) => message.includes("models.gate"))).toBe(true)
  })

  test("flags both contracts that need the agent file when it is absent", async () => {
    const fixture = await makeFixture()
    await rm(fixture.agentFile)
    const report = await checkAgreement(fixture.options)
    expect(report.findings.some((entry) => entry.check === "agent-roles")).toBe(true)
    expect(report.findings.some((entry) => entry.check === "build-agreement")).toBe(true)
    expect(report.roles).toEqual([])
  })

  test("flags an unreadable matrix without guessing the roles", async () => {
    const fixture = await makeFixture()
    await writeFile(fixture.matrixPath, "{ not json", "utf8")
    const report = await checkAgreement(fixture.options)
    expect(report.findings.some((entry) => entry.check === "agent-roles" && entry.message.includes("not readable"))).toBe(true)
    expect(report.findings.some((entry) => entry.check === "build-agreement" && entry.message.includes("not readable"))).toBe(true)
    expect(report.roles).toEqual([])
  })

  test("flags a readable agent file that names no roles", async () => {
    const fixture = await makeFixture()
    // r1 m-4: zero named roles used to pass check (i) vacuously.
    const noRolesAgent = ["# orchestrator", "", "The matrix lives in `" + fixture.matrixPath + "`.", "", "No role table in this variant.", ""].join("\n")
    await writeFile(fixture.agentFile, noRolesAgent, "utf8")
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(false)
    expect(report.roles).toEqual([])
    expect(report.findings.some((entry) => entry.check === "agent-roles" && entry.message.includes("names no roles"))).toBe(true)
  })
})

describe("build agreement (ii)", () => {
  test("flags when the agent names a different matrix file", async () => {
    const fixture = await makeFixture()
    await writeFile(fixture.agentFile, agentMarkdown(join(fixture.dir, "elsewhere", "orchestrator-matrix.json")), "utf8")
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(false)
    const finding = report.findings.find((entry) => entry.check === "build-agreement")
    expect(finding?.message).toContain(join(fixture.dir, "elsewhere"))
    expect(finding?.message).toContain(fixture.matrixPath)
  })

  test("expands ~ in the agent-named path before comparing", async () => {
    const fixture = await makeFixture()
    await writeFile(fixture.agentFile, agentMarkdown("~/opencode/orchestrator-matrix.json"), "utf8")
    const report = await checkAgreement(fixture.options)
    const expanded = join(homedir(), "opencode", "orchestrator-matrix.json")
    const finding = report.findings.find((entry) => entry.check === "build-agreement")
    expect(finding?.message).toContain(expanded)
  })

  test("flags a models.build without the provider/model shape", async () => {
    const fixture = await makeFixture()
    await writeFile(
      fixture.matrixPath,
      JSON.stringify({ models: { ...DEFAULT_MODELS, build: "qwen4-35b" } }),
      "utf8",
    )
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(false)
    expect(report.build.buildShape).toBe("malformed")
    expect(report.findings.some((entry) => entry.check === "build-agreement" && entry.message.includes("qwen4-35b"))).toBe(true)
  })

  test("flags a missing models.build", async () => {
    const fixture = await makeFixture()
    const { build: _build, ...rest } = DEFAULT_MODELS
    await writeFile(fixture.matrixPath, JSON.stringify({ models: rest }), "utf8")
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(false)
    expect(report.build.buildShape).toBe("missing")
    expect(report.findings.some((entry) => entry.check === "build-agreement" && entry.message.includes("models.build"))).toBe(true)
  })
})

describe("ledger parse (iii)", () => {
  test("flags every parser warning, per slug", async () => {
    const fixture = await makeFixture()
    await mkdir(join(fixture.orchestrationDir, "dirty"), { recursive: true })
    await writeFile(join(fixture.orchestrationDir, "dirty", "state.md"), DIRTY_STATE, "utf8")
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(false)
    const dirty = report.slugs.find((entry) => entry.slug === "dirty")
    expect(dirty?.status).toBe("warnings")
    expect(dirty?.warnings).toContain('backlog row "D1" has 6 cells, header has 5')
    expect(report.findings.some((entry) => entry.check === "ledger-parse" && entry.message.startsWith("dirty:"))).toBe(true)
    expect(report.slugs.find((entry) => entry.slug === "clean")?.status).toBe("pass")
  })

  test("skips a slug with no state.md and ignores helper directories", async () => {
    const fixture = await makeFixture()
    const report = await checkAgreement(fixture.options)
    expect(report.slugs.map((entry) => entry.slug)).toEqual(["clean", "plan-only"])
    expect(report.findings).toEqual([])
  })

  test("flags a state.md that cannot be read", async () => {
    const fixture = await makeFixture()
    // A directory where the file must be: portable "unreadable", no chmod needed.
    await mkdir(join(fixture.orchestrationDir, "broken", "state.md"), { recursive: true })
    const report = await checkAgreement(fixture.options)
    expect(report.slugs.find((entry) => entry.slug === "broken")?.status).toBe("unreadable")
    expect(report.findings.some((entry) => entry.check === "ledger-parse" && entry.message.startsWith("broken:"))).toBe(true)
  })

  test("notes an absent orchestration root instead of passing silently", async () => {
    const fixture = await makeFixture()
    const report = await checkAgreement({ ...fixture.options, orchestrationDir: join(fixture.dir, "nope", ".orchestration") })
    expect(report.ok).toBe(true)
    expect(report.slugs).toEqual([])
    expect(report.notes.some((note) => note.includes("nope"))).toBe(true)
  })

  test("a non-default orchestration dir name is reported, not audited from a mixed tree", async () => {
    const fixture = await makeFixture()
    // r1 m-1: the conventional sibling tree holds real plans; the requested
    // dir holds none. Enumerating <parent>/.orchestration while reading the
    // requested dir would attribute the conventional tree's slugs here.
    const weirdDir = join(fixture.dir, "projects", "plan-archive")
    await mkdir(weirdDir, { recursive: true })
    const report = await checkAgreement({ ...fixture.options, orchestrationDir: weirdDir })
    expect(report.findings.some((entry) => entry.check === "ledger-parse" && entry.message.includes("not named .orchestration"))).toBe(true)
    expect(report.slugs).toEqual([])
  })
})

describe("plugin ids (iv)", () => {
  test("flags the same spec listed twice", async () => {
    const fixture = await makeFixture()
    await writeFile(fixture.configPath, JSON.stringify({ plugins: ["context-mode", "context-mode"] }), "utf8")
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(false)
    const duplicate = report.plugins.duplicates.find((entry) => entry.id === "context-mode")
    expect(duplicate).toBeDefined()
    expect(duplicate?.owners).toHaveLength(2)
    expect(report.findings.some((entry) => entry.message.includes('"context-mode" resolves twice'))).toBe(true)
  })

  test("flags a git spec and a local checkout resolving to the same package", async () => {
    const fixture = await makeFixture()
    await writeFile(
      fixture.configPath,
      JSON.stringify({ plugins: ["git+https://github.com/carreira-cloud/opencode-plan-orchestrator-panel.git"] }),
      "utf8",
    )
    await writeCachedPackage(fixture.npmCacheDir, "opencode-plan-orchestrator-panel", "plan-orchestrator-panel")
    await mkdir(join(fixture.discoveryDir, "plan-orchestrator-panel"), { recursive: true })
    await writeFile(
      join(fixture.discoveryDir, "plan-orchestrator-panel", "package.json"),
      JSON.stringify({ name: "plan-orchestrator-panel" }),
      "utf8",
    )
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(false)
    const duplicate = report.plugins.duplicates.find((entry) => entry.id === "plan-orchestrator-panel")
    expect(duplicate).toBeDefined()
    expect(duplicate?.owners.some((owner) => owner.includes("config"))).toBe(true)
    expect(duplicate?.owners.some((owner) => owner.includes("discovery"))).toBe(true)
  })

  test("flags two specs resolving to the same package at different versions", async () => {
    const fixture = await makeFixture()
    await writeFile(fixture.configPath, JSON.stringify({ plugins: ["foo", "foo@1.2.3"] }), "utf8")
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(false)
    expect(report.plugins.duplicates.some((entry) => entry.id === "foo")).toBe(true)
  })

  test("falls back to the repo name when the git package is not cached", async () => {
    const fixture = await makeFixture()
    await writeFile(
      fixture.configPath,
      JSON.stringify({ plugins: ["git+https://github.com/carreira-cloud/opencode-uncached.git"] }),
      "utf8",
    )
    await mkdir(join(fixture.discoveryDir, "opencode-uncached"), { recursive: true })
    const report = await checkAgreement(fixture.options)
    expect(report.plugins.duplicates.some((entry) => entry.id === "opencode-uncached")).toBe(true)
  })

  test("flags a path spec that duplicates a discovery entry", async () => {
    const fixture = await makeFixture()
    const checkout = join(fixture.dir, "checkout", "rtk")
    await mkdir(checkout, { recursive: true })
    await writeFile(join(checkout, "index.ts"), "// plugin\n", "utf8")
    await writeFile(fixture.configPath, JSON.stringify({ plugins: [checkout] }), "utf8")
    const report = await checkAgreement(fixture.options)
    expect(report.plugins.duplicates.some((entry) => entry.id === "rtk")).toBe(true)
  })

  test("notes an absent discovery dir instead of failing", async () => {
    const fixture = await makeFixture()
    await rm(fixture.discoveryDir, { recursive: true, force: true })
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(true)
    expect(report.notes.some((note) => note.includes("discovery"))).toBe(true)
  })

  test("flags an unreadable opencode config", async () => {
    const fixture = await makeFixture()
    await rm(fixture.configPath)
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(false)
    expect(report.findings.some((entry) => entry.check === "plugin-ids" && entry.message.includes("not readable"))).toBe(true)
  })

  test("attributes a cached git install to the requested repo, not the first git-looking dep", async () => {
    const fixture = await makeFixture()
    // r1 m-2: the install root lists a transitive git dep BEFORE its own entry.
    await writeFile(
      fixture.configPath,
      JSON.stringify({ plugins: ["git+https://github.com/carreira-cloud/opencode-plan-orchestrator-panel.git"] }),
      "utf8",
    )
    const tsDir = join(fixture.npmCacheDir, "git-opencode-plan-orchestrator-panel-deadbeef", "1700000000000")
    await mkdir(tsDir, { recursive: true })
    await writeFile(
      join(tsDir, "package.json"),
      JSON.stringify({
        dependencies: {
          "some-transitive-lib": "github:someone/some-transitive-lib",
          "plan-orchestrator-panel": "github:carreira-cloud/opencode-plan-orchestrator-panel",
        },
      }),
      "utf8",
    )
    // A local checkout of the same package makes the correct attribution
    // observable: only the right package name resolves to a duplicate.
    await mkdir(join(fixture.discoveryDir, "plan-orchestrator-panel"), { recursive: true })
    await writeFile(
      join(fixture.discoveryDir, "plan-orchestrator-panel", "package.json"),
      JSON.stringify({ name: "plan-orchestrator-panel" }),
      "utf8",
    )
    const report = await checkAgreement(fixture.options)
    expect(report.ok).toBe(false)
    const duplicate = report.plugins.duplicates.find((entry) => entry.id === "plan-orchestrator-panel")
    expect(duplicate).toBeDefined()
  })
})

describe("expandHome", () => {
  test("expands ~ and ~/… to the home directory", () => {
    expect(expandHome("~")).toBe(homedir())
    expect(expandHome("~/a/b")).toBe(join(homedir(), "a", "b"))
  })

  test("leaves absolute and relative paths untouched", () => {
    expect(expandHome("/abs/path")).toBe("/abs/path")
    expect(expandHome("rel/path")).toBe("rel/path")
  })
})

describe("formatAgreementReport", () => {
  test("names every contract and each finding in the human report", async () => {
    const fixture = await makeFixture()
    await mkdir(join(fixture.orchestrationDir, "dirty"), { recursive: true })
    await writeFile(join(fixture.orchestrationDir, "dirty", "state.md"), DIRTY_STATE, "utf8")
    const report = await checkAgreement(fixture.options)
    const text = formatAgreementReport(report)
    expect(text).toContain("agent-roles")
    expect(text).toContain("build-agreement")
    expect(text).toContain("ledger-parse")
    expect(text).toContain("plugin-ids")
    expect(text).toContain("FAIL")
    expect(text).toContain("dirty:")
  })

  test("summarises a passing run", async () => {
    const fixture = await makeFixture()
    const text = formatAgreementReport(await checkAgreement(fixture.options))
    expect(text).toContain("OK")
  })

  test("separates unnamed roles from an unavailable input", async () => {
    const fixture = await makeFixture()
    // r1 m-4: the human line must not blame an unavailable file when the file
    // was read and simply names no roles.
    const noRolesAgent = ["# orchestrator", "", "The matrix lives in `" + fixture.matrixPath + "`.", "", "No role table in this variant.", ""].join("\n")
    await writeFile(fixture.agentFile, noRolesAgent, "utf8")
    const text = formatAgreementReport(await checkAgreement(fixture.options))
    expect(text).toContain("names no roles")
    expect(text).not.toContain("no roles could be read")
  })

  test("the report survives JSON serialisation", async () => {
    const fixture = await makeFixture()
    const report = await checkAgreement(fixture.options)
    expect(JSON.parse(JSON.stringify(report))).toEqual(report as unknown as object)
  })
})