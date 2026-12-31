/**
 * Corpus band and structural assertions over the real plans.
 *
 * These tests read the operator's `.orchestration/` directory. They are skipped
 * when it is absent, so the suite still runs on a clean machine. The band exists
 * because the naive implementation (comparing a ledger heading to a task id)
 * flagged 84 of 84 approved deliverables; a correct one must stay far below.
 */

import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { auditPlan } from "../src/core/audit.ts"
import { loadPlans } from "../src/core/state.ts"

// Configurable: the suite still runs (skipped) on a machine with no corpus.
const ROOT = process.env.PLAN_CORPUS_ROOT ?? join(homedir(), "Projects")
const hasCorpus = existsSync(`${ROOT}/.orchestration`)
const suite = hasCorpus ? describe : describe.skip

suite("corpus", () => {
  test("every unknown carries a reason and no rule passes without evidence", async () => {
    const plans = await loadPlans(ROOT)
    expect(plans.length).toBeGreaterThan(0)

    for (const plan of plans) {
      const audit = auditPlan(plan)
      for (const unknown of audit.unknowns) {
        expect(typeof unknown.reason).toBe("string")
        expect(unknown.reason.length).toBeGreaterThan(0)
      }
      for (const outcome of audit.rules) {
        if (outcome.state === "violated") {
          expect(outcome.findings.length).toBeGreaterThan(0)
        }
        // A plan with no round ledger can never be "pass" on evidence rules.
        // No ledger: either unknown (approved work exists) or na (nothing to check).
        if ((outcome.id === "G1" || outcome.id === "G2") && !plan.sections.ledger) {
          expect(["unknown", "na"]).toContain(outcome.state)
        }
      }
    }
  })

  test("certification follows the LAB file verdict, not the prose", async () => {
    // The prose guess disagreed with reality on 7 of 29 plans; the file is the
    // record — including the plans whose file says NOT CERTIFIED.
    for (const plan of await loadPlans(ROOT)) {
      const path = join(plan.directory, "LAB-CERTIFICATION.md")
      if (!existsSync(path)) continue
      const verdict = await readFile(path, "utf8")
      expect(plan.certified).toBe(!/\bnot\s+certified\b/i.test(verdict))
    }
  })

  test("stays inside the calibration band for G1 and G2", async () => {
    const plans = await loadPlans(ROOT)
    let g1 = 0
    let g2 = 0

    for (const plan of plans) {
      const audit = auditPlan(plan)
      g1 += audit.rules.find((entry) => entry.id === "G1")?.findings.length ?? 0
      g2 += audit.rules.find((entry) => entry.id === "G2")?.findings.length ?? 0
    }

    // Measured after increment 2: G1 = 11, G2 = 19. The band is deliberately not
    // zero: a handful of plans genuinely never recorded their gate runs, and that
    // is the finding this feature exists to surface.
    expect(g1).toBeLessThanOrEqual(30)
    expect(g2).toBeLessThanOrEqual(40)
  })
})
