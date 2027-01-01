#!/usr/bin/env bun
/**
 * The one agreement check, on demand (HARNESS.md, "What is missing" #2).
 *
 * Verifies the four contracts the harness keeps but never checked: the matrix
 * has the roles the agent names, the preflight's matrix equals the agent's
 * `models.build`, every audited `state.md` parses with zero warnings, and no
 * plugin id resolves twice. Read-only: it reads, parses and reports — never
 * writes, restarts or spawns.
 *
 *   bun bin/check-agreement.ts [options]
 *
 * Exit 0 when every contract agrees, 1 otherwise. A failure on a real config
 * file is a finding to report, not a reason to weaken the check.
 */

import { checkAgreement, expandHome, formatAgreementReport, type AgreementOptions } from "../src/core/agreement.ts"

const USAGE = `harness agreement check

  bun bin/check-agreement.ts [options]

  --agents-dir <dir>        agent definitions (default ~/.config/opencode/agents)
  --matrix <path>           model matrix (default the preflight's resolver)
  --orchestration-dir <dir> .orchestration/ to audit (default ~/Projects/.orchestration)
  --config <path>           opencode.json with the plugins array (default ~/.config/opencode/opencode.json)
  --discovery-dir <dir>     local plugin discovery dir (default ~/.config/opencode/plugins)
  --npm-cache <dir>         OpenCode npm cache for git-spec resolution (default ~/.cache/opencode/npm)
  --json                    machine-readable report instead of the human one
  --help                    this text

Paths accept ~ (it is expanded, never fed to the filesystem raw).`

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(USAGE)
  process.exit(0)
}

// `AgreementOptions` is readonly by contract; the CLI accumulates path flags
// one at a time, so the local builder drops the readonly modifier (type-only).
type MutableAgreementOptions = { -readonly [K in keyof AgreementOptions]: AgreementOptions[K] }
const options: MutableAgreementOptions = {}
const pathOptions = {
  "agents-dir": "agentsDir",
  matrix: "matrixPath",
  "orchestration-dir": "orchestrationDir",
  config: "configPath",
  "discovery-dir": "discoveryDir",
  "npm-cache": "npmCacheDir",
} as const satisfies Record<string, keyof AgreementOptions>

for (const [flag, key] of Object.entries(pathOptions)) {
  const value = arg(flag)
  if (value !== undefined) options[key] = expandHome(value)
}

const report = await checkAgreement(options)
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(formatAgreementReport(report))
}
process.exit(report.ok ? 0 : 1)