/**
 * The rule catalogue.
 *
 * Gate rules read one snapshot; drift rules read two. Both live here so the
 * audit has a single verdict surface.
 */

import { RULES as GATE_RULES } from "./gates.ts"
import { DRIFT_RULES } from "./drift.ts"
import type { Rule } from "../audit.ts"

export const RULES: readonly Rule[] = [...GATE_RULES, ...DRIFT_RULES]

/**
 * Rules safe to evaluate on every scrape: ledger-derived, no git, no disk.
 *
 * Probe-backed rules are excluded because a scrape must never wait on git; they
 * are available on `/plan/<slug>/audit`, which resolves probes explicitly.
 */
export const METRIC_RULES: readonly Rule[] = GATE_RULES.filter((rule) => (rule.needs ?? []).length === 0)

/**
 * Everything decidable from the ledger plus the previous reading: the metrics and
 * the panel use `METRIC_RULES` (no history, no git), routes that can read history
 * use this so the drift rules actually run.
 */
export const LEDGER_RULES: readonly Rule[] = [...METRIC_RULES, ...DRIFT_RULES]
