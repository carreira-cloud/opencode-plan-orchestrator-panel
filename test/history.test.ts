/**
 * History storage and diff semantics.
 *
 * `XDG_STATE_HOME` is redirected to a temporary directory so the suite never
 * touches the operator's real state.
 */

import { beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { PreviousSnapshot } from "../src/core/audit.ts"
import { appendSnapshot, diffFindings, historyPath, readHistory } from "../src/core/history.ts"

const snapshot = (hash: string, keys: string[] = []): PreviousSnapshot => ({
  hash,
  at: 1_700_000_000_000,
  verdict: keys.length > 0 ? "violated" : "pass",
  findings: keys.map((key) => ({ key, state: "violated" as const, severity: "C" as const })),
  counters: {
    approved: 1,
    approvedIds: ["D1"],
    deliverables: 2,
    rounds: 3,
    commits: 1,
    escalations: 0,
    budgetUsed: { deliverables: 1 },
  },
})

beforeEach(async () => {
  process.env.XDG_STATE_HOME = await mkdtemp(join(tmpdir(), "pop-state-"))
})

describe("history storage", () => {
  test("stores a reading and reads it back", async () => {
    await appendSnapshot("demo", snapshot("h1", ["G1:D1:gate-row-missing"]))
    const history = await readHistory("demo")
    expect(history).toHaveLength(1)
    expect(history[0].hash).toBe("h1")
  })

  test("does not store the same content twice", async () => {
    await appendSnapshot("demo", snapshot("h1"))
    await appendSnapshot("demo", snapshot("h1"))
    await appendSnapshot("demo", snapshot("h2"))
    const history = await readHistory("demo")
    expect(history.map((entry) => entry.hash)).toEqual(["h1", "h2"])
  })

  test("caps the ring at 50 readings", async () => {
    for (let index = 0; index < 55; index++) await appendSnapshot("demo", snapshot(`h${index}`))
    const history = await readHistory("demo")
    expect(history).toHaveLength(50)
    expect(history[history.length - 1].hash).toBe("h54")
  })

  test("ignores a reading written by an older key schema", async () => {
    // v1 snapshots carry suffix-less finding keys; diffing them against v2 would
    // report every such finding as fixed and new at once.
    await mkdir(dirname(historyPath("demo")), { recursive: true })
    await writeFile(historyPath("demo"), JSON.stringify({ version: 1, snapshots: [snapshot("h1")] }), "utf8")
    expect(await readHistory("demo")).toEqual([])
  })

  test("treats a corrupt file as empty", async () => {
    await appendSnapshot("demo", snapshot("h1"))
    await writeFile(historyPath("demo"), "{not json", "utf8")
    expect(await readHistory("demo")).toEqual([])
  })
})

describe("diffFindings", () => {
  test("classifies new, fixed, changed and still open keys", () => {
    const before = snapshot("h1", ["A", "B", "C"])
    before.findings[1] = { key: "B", state: "violated", severity: "M" }

    const after = snapshot("h2", ["A", "C", "D"])
    after.findings[1] = { key: "C", state: "unknown", severity: "C" }

    const diff = diffFindings(before, after)
    expect(diff.new).toEqual(["D"])
    expect(diff.fixed).toEqual(["B"])
    expect(diff.changed).toEqual(["C"])
    expect(diff.stillOpen).toEqual(["A"])
  })

  test("treats a first reading as all new", () => {
    const diff = diffFindings(undefined, snapshot("h1", ["A"]))
    expect(diff.new).toEqual(["A"])
    expect(diff.fixed).toEqual([])
  })
})
