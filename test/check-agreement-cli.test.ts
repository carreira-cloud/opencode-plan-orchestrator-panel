/**
 * The CLI layer: exit codes and the --json shape, spawned against throwaway
 * fixture dirs (r1 m-3, alavanca 1).
 *
 * Exit 0/1 is an acceptance criterion, so the binary itself is the subject:
 * mutating `process.exit(report.ok ? 0 : 1)` in bin/check-agreement.ts fails
 * one of these tests in either direction (always-0 fails the broken fixture,
 * always-1 fails the clean one). The six path flags are injectable, so every
 * fixture stays inside a throwaway dir — the check itself stays read-only.
 */

import { describe, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const run = promisify(execFile)
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const cli = join(repoRoot, "bin", "check-agreement.ts")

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

interface CliFixture {
  readonly dir: string
  readonly args: string[]
  readonly agentFile: string
}

/** A fully injectable fixture: every path flag points inside the throwaway dir. */
async function makeCliFixture(): Promise<CliFixture> {
  const dir = await mkdtemp(join(tmpdir(), "pop-cli-"))
  const agentsDir = join(dir, "agents")
  const matrixPath = join(dir, "config", "orchestrator-matrix.json")
  const orchestrationDir = join(dir, "projects", ".orchestration")
  const configPath = join(dir, "config", "opencode.json")
  const discoveryDir = join(dir, "plugins")
  const npmCacheDir = join(dir, "npm-cache")

  await mkdir(agentsDir, { recursive: true })
  await mkdir(join(orchestrationDir, "clean"), { recursive: true })
  await mkdir(dirname(configPath), { recursive: true })
  await mkdir(discoveryDir, { recursive: true })
  await mkdir(npmCacheDir, { recursive: true })

  await writeFile(
    matrixPath,
    JSON.stringify({ models: { build: "local_llm/qwen4", review: "melious/glm-5.3-flash" } }),
    "utf8",
  )
  await writeFile(
    join(agentsDir, "orchestrator.md"),
    [
      "# orchestrator",
      "",
      "The matrix lives in `" + matrixPath + "`.",
      "",
      "| Role | Resolved from |",
      "| --- | --- |",
      "| Build | `models.build` |",
      "| Review | `models.review` |",
    ].join("\n"),
    "utf8",
  )
  await writeFile(join(orchestrationDir, "clean", "state.md"), CLEAN_STATE, "utf8")
  await writeFile(configPath, JSON.stringify({ plugins: [] }), "utf8")
  await writeFile(join(discoveryDir, "rtk.ts"), "// hook\n", "utf8")

  return {
    dir,
    agentFile: join(agentsDir, "orchestrator.md"),
    args: [
      "--agents-dir",
      agentsDir,
      "--matrix",
      matrixPath,
      "--orchestration-dir",
      orchestrationDir,
      "--config",
      configPath,
      "--discovery-dir",
      discoveryDir,
      "--npm-cache",
      npmCacheDir,
    ],
  }
}

async function runCli(args: readonly string[]): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await run(process.execPath, [cli, ...args], { maxBuffer: 16 * 1024 * 1024 })
    return { code: 0, stdout }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string }
    return { code: typeof failure.code === "number" ? failure.code : -1, stdout: failure.stdout ?? "" }
  }
}

describe("check-agreement CLI", () => {
  test("exits 0 on a fixture where every contract agrees", async () => {
    const fixture = await makeCliFixture()
    const { code, stdout } = await runCli(fixture.args)
    expect(code).toBe(0)
    expect(stdout).toContain("OK — all contracts agree")
  })

  test("exits 1 on a broken fixture and names the findings", async () => {
    const fixture = await makeCliFixture()
    await rm(fixture.agentFile)
    const { code, stdout } = await runCli(fixture.args)
    expect(code).toBe(1)
    expect(stdout).toContain("FAIL")
    expect(stdout).toContain("orchestrator agent file not found")
  })

  test("--json emits the report shape, clean and broken", async () => {
    const fixture = await makeCliFixture()
    const clean = await runCli([...fixture.args, "--json"])
    expect(clean.code).toBe(0)
    const cleanReport = JSON.parse(clean.stdout) as Record<string, unknown>
    expect(Object.keys(cleanReport).sort()).toEqual(["build", "findings", "notes", "ok", "plugins", "roles", "slugs"])
    expect(cleanReport.ok).toBe(true)
    expect(cleanReport.findings).toEqual([])

    await rm(fixture.agentFile)
    const broken = await runCli([...fixture.args, "--json"])
    expect(broken.code).toBe(1)
    const brokenReport = JSON.parse(broken.stdout) as { ok: boolean; findings: { check: string }[] }
    expect(brokenReport.ok).toBe(false)
    expect(brokenReport.findings.length).toBeGreaterThan(0)
  })
})
