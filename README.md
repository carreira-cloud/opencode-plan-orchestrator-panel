# plan-orchestrator-panel

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![OpenCode V2](https://img.shields.io/badge/OpenCode-V2-black.svg)](https://opencode.ai)
[![Release v0.4.0](https://img.shields.io/badge/release-v0.4.0-blue.svg)](https://github.com/carreira-cloud/opencode-plan-orchestrator-panel/releases)

OpenCode plugin that surfaces the plan orchestrator's state two ways:

- **TUI panel** — the active plan, its progress bar and its deliverables, live from `.orchestration/<plan-slug>/state.md`.
- **HTTP endpoint** — Prometheus metrics and JSON on `http://127.0.0.1:9464` (no dependency on the OpenCode API port).

Both read the same parser, so the panel and the scrape can never disagree.

## Part of the Agent Harness

This repository is one piece of the **Agent Harness** consulting kit:

- **[opencode-eval-ops](https://github.com/carreira-cloud/opencode-eval-ops)** — the protocol: the `Plan Orchestrator` agent, the `opencode-subagent-orchestrator` skill and the model-matrix example, shipped as one OpenCode plugin.
- **[plan-orchestrator-panel](https://github.com/carreira-cloud/opencode-plan-orchestrator-panel)** — observability and gates: the TUI plan panel and the Prometheus metrics endpoint.
- **[llm-eval-ops](https://github.com/carreira-cloud/llm-eval-ops)** — the measurement: session harvest, KPIs and eval runs.
- **Landing page** — [carreira.cloud/harness](https://carreira.cloud/harness/): the kit overview and entry point.

## Why a separate port

OpenCode plugins cannot mount routes on the OpenCode API server (the server plugin
context exposes tools, hooks, transforms and events — no route registration). The
server part therefore starts its own small listener, which is what Prometheus
scrapes. It binds `127.0.0.1` by default.

## Layout

```
plan-orchestrator-panel/
├── package.json          # exports "." (server) and "./tui" (panel)
├── tsconfig.json
├── src/
│   ├── index.ts          # server part: starts/stops the listener
│   ├── tui.tsx           # TUI part: panel, keys, resume/annotate
│   └── core/
│       ├── state.ts      # .orchestration discovery + state.md parser
│       ├── audit.ts      # rule contract, pipeline, rollup
│       ├── probes.ts     # git/fs probes, memoised and budgeted
│       ├── history.ts    # snapshot ring (schema v2) + diff
│       ├── metrics.ts    # Prometheus exposition
│       ├── http.ts       # routes (host-independent)
│       ├── resume.ts     # resume intents + annotate target
│       ├── launch.ts     # preflight + Plannotator binary resolution
│       └── rules/
│           ├── gates.ts  # G1–G14
│           ├── drift.ts  # DR1–DR3
│           └── index.ts  # catalogue + scrape subset
└── test/                 # state, audit, drift, history, metrics, probes,
                          # resume, launch, http, corpus
```

## Install

Published at `github.com/carreira-cloud/opencode-plan-orchestrator-panel` (MIT).

Install from git, so every machine runs the same build:

```sh
opencode plugin add git+https://github.com/carreira-cloud/opencode-plan-orchestrator-panel.git
```

or point at a checkout (what this machine does, for development):

```
~/.config/opencode/plugins/plan-orchestrator-panel/   # global, all projects
<repo>/.opencode/plugins/plan-orchestrator-panel/     # project only
```

Note that these two are different sources of truth: with the git spec, edits in
the local directory are ignored in favour of the cached snapshot. Choose one.

OpenCode picks up direct files and immediate package directories from both
locations. Saving a file in the directory hot-reloads the plugin (allow a few
seconds); `/reload` forces it.

Verify it loaded:

```sh
opencode plugin list | grep plan-orchestrator-panel
curl -s localhost:9464/plans | head
```

### Updating a git-spec install

The git spec resolves once into an npm-cache snapshot —
`~/.cache/opencode/npm/git-<repo>-<spec-hash>/node_modules/<pkg>/` — a packed
copy with **no `.git`** and no hot reload. A bare repository spec (no `#branch`,
`#tag` or `#commit`) **stays on the version it installed**: restarting OpenCode
does not re-resolve it. (Verified live 2026-12-31: the cache kept the snapshot
installed at 15:12 while the remote had moved on, and `opencode plugin check`
reported `plan-orchestrator-panel <old-commit> (update available)`.)

Rollout procedure — the remote is the source the git spec resolves from:

1. push the commit to GitHub (the dev checkout stays the sidecar's source of truth);
2. `opencode plugin check` — reports the outdated snapshot;
3. `opencode plugin update git+https://github.com/carreira-cloud/opencode-plan-orchestrator-panel.git`
   (or bare `opencode plugin update` for every outdated package) — installs the
   new snapshot;
4. `opencode service restart` — a running service keeps the loaded module in
   memory; the server loads cached package plugins immediately at startup;
5. verify: `opencode plugin list` shows the new commit — it reports the cache,
   not the loaded module. The panel's own `/version` from a cached snapshot
   degrades `commit`/`tag`/`dirty` to `null` (no `.git` to read), so the
   build-identity check (`/version.commit == HEAD`, `dirty: false`) runs against
   the **sidecar** from the checkout, not the git-spec copy.

Clearing the cache or re-running `opencode plugin add` is not the update
mechanism — `plugin check` reports and `plugin update` installs (OpenCode V2
docs, "Configure plugins"). To make the plugin follow the branch automatically,
write the spec with a branch (`git+https://…git#main`): OpenCode then checks on
startup and every 24 hours, installs a newer version and reloads it; a full
commit hash in the spec stays pinned forever.

## Configure

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/plan-orchestrator-panel",
      "options": {
        "port": 9464,          // listener port
        "host": "127.0.0.1",   // "0.0.0.0" to allow a remote Prometheus
        "directory": "/repo",  // explicit root holding .orchestration/
        "metrics": true        // false = panel only, no listener
      }
    }
  ]
}
```

Root resolution tries, in order: `directory`, `location.project.canonical`,
`location.project.directory`, `location.directory`, then `process.cwd()`. Each is
walked upwards for `.orchestration/`, and finally its immediate children are
searched — a global install can be loaded for `$HOME` while the plans live in a
workspace directly below it. Once a root that holds plans is found it is kept, so
a plan started later still appears.

## Panel

| Key | Action |
| --- | --- |
| `/plan` | pick a plan (dialog when several) and open the panel |
| `/plan <slug>` | open one plan directly |
| `↑` / `↓` (or `k` / `j`) | move between deliverables — works in the list and while a detail is open |
| `return` | open the selected deliverable's detail; `return` again goes back to the list |
| `g` | toggle the gate audit view (one line per ledger rule; probe-backed rules are on `/plan/<slug>/audit`) |
| `p` | switch between the current plan and the list of every plan |
| `n` | jump to the next deliverable that is not approved |
| `s` | resume: preflight, confirm, then launch a run for the selected deliverable |
| `o` | open the plan in Plannotator for review/annotation |
| `h` | hygiene: move TRACKING malformed backlog rows into the log and create a missing `PLAN.md` pointer (deliverable-shaped rows are reported, never moved; status sync is CLI-only — see [Plan hygiene](#plan-hygiene)) |
| `r` | re-read the ledger now |
| `f` | fullscreen |
| `escape` / `q` | close |

The detail view shows the goal, status, builder, stack, dependencies, skills,
artefacts, **acceptance criteria** (one bullet per criterion, `; `-separated cells
are split) and the verification command, plus the status verdict exactly as
written in `state.md`. Missing criteria are stated as "not recorded in the
backlog" rather than left blank, and very long fields are clipped so one row
cannot push the panel out of view.

A plan whose rules could not decide shows `N rule(s) could not decide` in dim —
never in red, because `unknown` is not a finding. The panel refreshes every 3 s. `home.footer.status` also carries a
`PLAN 2/5` badge that refreshes every 15 s.

Deliverable status is normalised from the free-text status cell:

| Canonical | Recognises |
| --- | --- |
| `approved` | APPROVED, CERTIFIED, DONE, COMPLETE, COMPLETO, CONCLUÍDO, MERGED, CLOSED, BUILT, SHIPPED |
| `in_progress` | in-progress, in-review, building, reviewing, running, active, wip, em curso, em andamento |
| `pending` | pending, pendente, not-started, todo, queued, open, por fazer |
| `escalated` | any `escalat…` |
| `blocked` | blocked, blocking, gated, bloqueado |
| `other` | blank, `—`, or anything unrecognised |

Because `state.md` is free-form Markdown, the parser is defensive and reports what
it had to guess:

- a row with a different cell count than the header is still read (status is the
  last column; a shell pipeline in a verification cell adds a stray `|`);
- a row that omits its status falls back to the verdict recorded for that
  deliverable elsewhere in the document;
- a bullet-list backlog (`### D1 — goal` with `- **Status**: …`) is read when the
  plan has no backlog table.

Every such assumption lands in the panel as a parse warning and in
`plan_orchestrator_parse_warnings`.

## Endpoints

| Route | Returns |
| --- | --- |
| `GET /metrics` | Prometheus text exposition (`?plan=<slug>` narrows to one plan) |
| `GET /plans` | JSON summary of every plan |
| `GET /plan/<slug>` | JSON snapshot (tasks with acceptance criteria and builder fields, budget, rounds, escalations, warnings) |
| `GET /plan/<slug>/tasks` | JSON task array |
| `GET /healthz` | `ok` — for liveness probes |
| `GET /version` | JSON build identity — all seven fields: `name` and `version` (package.json), git `commit` (HEAD), `dirty` flag, latest reachable `tag`, `listener` kind, `.orchestration` `root` |

`/version` notes: `commit`+`tag` are memoised **once per process** — the code a
process runs cannot change without a restart, so re-reading HEAD would report a
commit newer than the running code (the stale-module symptom the route exists to
close); `dirty` keeps a 60 s TTL. Consequence: after tagging the same commit,
`/version.tag` stays stale until the next safe sidecar restart. The git `tag`
is the **authoritative build identity** — package.json `version` follows the
repo convention of staying at `0.1.0` (recorded coordinator decision; do not
bump it per release). From a git-spec cached snapshot there is no `.git`, so
`commit`/`tag`/`dirty` degrade to `null` — the identity check runs against the
sidecar from the checkout (Two topologies, below).

## Resume and launch

`s` resumes the selected deliverable (or the plan). It is deliberately a sequence,
not a single action:

1. **Preflight** decides whether a run may happen at all.
2. **Confirmation** shows the exact model, agent and remaining budget.
3. Only then does it spawn `opencode run` (detached) with the prompt built from the
   ledger.

A resume intent is written first, so a launch always leaves a trace of why:

```
$XDG_STATE_HOME/opencode/plan-orchestrator-panel/intents/<slug>.json
{ "slug": "...", "deliverable": "D3", "title": "...", "prompt": "...", "at": ... }
```

### Preflight rules

| rule | effect |
| --- | --- |
| model matrix readable and has `models.build` | **blocker** |
| `options.agent` exists as `agents/<id>.md` | **blocker** when named but missing |
| plan has a round ledger | **blocker** — nothing to resume from |
| target deliverable is not already approved | **blocker** |
| plan still has work (not all approved) | **blocker** when nothing is left |
| `subagent runs` remaining readable and `>= 2` | **blocker** — the protocol's escalation floor |
| open escalation recorded | **warning** — confirming the launch *is* the decision |
| model on a `singleSlot` provider | **warning** — a concurrent run swaps models |
| matrix↔session reconcile drift or gap | **warning** — non-blocking; the launch decision stays with the operator |

Measured on the 29 plans in this repo: **6 launchable**, 10 have a ledger and work
to do, 4 of those are blocked only by an unreadable budget row, and the rest have no
ledger or nothing left.

### Reconcile (matrix ↔ session)
The harness's contract #1 — what the matrix declares for each role versus what the
running session actually uses — had no verifier, and the drift it was meant to catch
already happened: the live coordinator session ran the build model while the matrix's
`coordinator` row declared another (assessment 2026-12-31, alavanca 3). Reconcile runs
at startup and on every preflight:

- **divergence** → a finding naming role, declared and observed;
- **not observable** → `unknown` with a reason. Never a false pass: an unobserved role
  is `unknown`, and the report is only `ok` when every declared role was observed and
  matched.

Observation is best-effort and read-only (invariant 2). The default source reads the
OpenCode service file (`$XDG_STATE_HOME/opencode/service.json`) and queries the session
API (`GET /api/session`) for the root session running the orchestrator agent; when that
file is absent or the API unreachable, every role degrades to `unknown` with the reason
rather than guessing. Only the coordinator role maps to a session — the other roles
report `no session maps to this role from the panel`.

Surfaces: one startup log line (`[plan-orchestrator-panel] reconcile: …`, from
`startPlanServer`, so both the plugin and the sidecar emit it), the preflight warnings
above, and a TUI footer chip. The chip is verified by tests; its **live in-plugin
rendering is a documented gap** — it cannot be observed without killing the running
OpenCode session, exactly as the sidecar `/version` route was verified live via the
sidecar and not in-plugin. Set `"reconcile": false` in the plugin options to skip the
startup line, and `"reconcileTimeoutMs"` (default 2000) to budget the observation
query — a slow session API then costs at most that many milliseconds of startup,
never seconds.

### Options

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/plan-orchestrator-panel",
      "options": {
        "agent": "orchestrator",                       // optional; CLI default otherwise
        "allowRun": false,                             // queue the intent, never launch
        "matrixPath": "~/.config/opencode/orchestrator-matrix.json",
        "agentsDir": "~/.config/opencode/agents"
      }
    }
  ]
}
```

`~/.config/opencode/agents/orchestrator.md` exists, so preflight **prefers it**
automatically (`Plan Orchestrator`, `mode: primary`, no pinned model — the matrix
decides). Without it, a run falls back to the CLI default agent and says so in the
confirmation dialog. Set `options.agent` to force a different persona.

Nothing is ever written into `.orchestration/`; the ledger stays owned by the
orchestrator.

## Review in Plannotator

`o` opens the selected plan in [Plannotator](https://plannotator.ai)'s annotation UI
so it can be reviewed or amended, not just read.

**It spawns the CLI, it does not dispatch the slash command.** Dispatching
`plannotator-annotate` would run a prompt template that asks an *agent* to execute
the binary — a keypress could start a budget-spending turn while the panel toasted
success. So `o`:

1. resolves the target — `PLAN.md` when recorded, otherwise `state.md`
   (`annotateTarget` in `core/resume.ts`);
2. resolves the binary with `resolvePlannotatorBinary()` (PATH plus `~/.local/bin`);
3. spawns `plannotator annotate <file> --title …` and reports success only on the
   real `spawn` event, with an `error` listener for ENOENT;
4. when the binary is missing, writes a resume intent instead of pretending
   something opened.

The plugin is installed globally (`@plannotator/opencode` in `opencode.json`) with:

```jsonc
{
  "package": "@plannotator/opencode",
  "options": {
    "workflow": "plan-agent",
    "planningAgents": ["plan", "orchestrator"]
  }
}
```

`planningAgents` is why the coordinator can submit a plan for review through
Plannotator's `submit_plan`; the default only covers the built-in `plan` agent.

## Plan hygiene

The ledger accumulates three kinds of dirt during execution. The panel key `h`
(and `bun bin/hygiene.ts` on the CLI) clean them — detection is pure, repairs are
lossless, and status sync never guesses.

- **Malformed backlog rows** — rows written during execution whose cell count
  differs from the `## Delivery backlog` header. Hygiene classifies each one by
  its first cell, and only one class is ever moved:
  - **tracking** — not deliverable-shaped (the id cell does not match `D\d+`,
    e.g. `PR #86 (webapp)`): append-only tracking noise. Hygiene moves the row's
    FULL raw text into an appended log entry («HIGIENE backlog — consolidação»)
    and deletes it from the table — lossless, recoverable through git history.
    Precedent: newsletter-onda2's «consolidação 16→10 linhas».
  - **deliverable extra-pipes** — deliverable-shaped (id cell matches `D\d+`,
    annotations like `D2 — **APPROVED**` included) with MORE cells than the
    header: an unescaped `|` inside a cell. The parser resolves the status from
    the LAST cell, so the row still counts as exactly one deliverable — a
    cosmetic markdown issue. **Report-only, never moved**: moving it would drop
    a real deliverable from the panel's count. Repair by hand: replace the
    interior `|` with `·` (the panel's `splitRow` splits on every pipe
    regardless of escaping, so `\|` does not change parsing).
  - **deliverable short** — deliverable-shaped with FEWER cells than the header
    (a missing/merged column). The parser gives such rows no status (`other`),
    so the progress bar misreads them. **Report-only, never moved** — the
    report states the cell counts and whether the row's last cell still reads
    as a status (a middle column is then the missing one); realign by hand.
- **Missing `PLAN.md`** — the plan document often lives outside the workspace. A
  generated pointer records the ledger's `- **Plan ref:**` line and links to
  `state.md` and `LAB-CERTIFICATION.md`; an existing file is never overwritten.
- **Stale status cells** — a plan can be certified while its backlog still says
  pending/in_progress. This is judgement work: the tool proposes a sync only
  when exactly one distinct log entry mentions the deliverable with an approval
  keyword (word-boundary — `D1` never matches `D10`), and otherwise reports the
  candidate untouched.

`state.md` is backed up to
`~/.local/state/opencode/plan-orchestrator-panel/hygiene-backups/<timestamp>/`
before its first write of any run.

```bash
bun bin/hygiene.ts                 # dry-run over all plans; exit 1 when issues found (CI gate)
bun bin/hygiene.ts <slug> --json   # machine-readable report for one plan
bun bin/hygiene.ts --fix           # structural repairs (rows + pointers), with backups
bun bin/hygiene.ts --update-status # additionally apply evidenced syncs (implies --fix)
```

The panel key (`h`) runs the structural repairs only — status sync stays behind
the CLI's explicit `--update-status` flag.

## Web

The listener serves a browser view of the same data the panel shows:

```
http://127.0.0.1:9464/          # HTML: every plan, deliverables, gate audit
http://127.0.0.1:9464/metrics   # Prometheus
http://127.0.0.1:9464/audit     # JSON for all plans
```

It is server-rendered from the same parser and the same auditor, with **no
dependency on which OpenCode client is attached** — which matters, because
OpenCode's `wasm32` web build only runs precompiled built-in bundles and does not
load third-party plugin folders. The TUI panel (`./tui`) exists only in a terminal
and there is no `plugin.toml`/GUI half here, so the browser gets the HTTP surface
instead of a native panel.

Every interpolated value is escaped (`escapeHtml`): plan titles and goals are
written by agents, and a ledger must not be able to inject markup into this page.

## Two topologies

The web path imports nothing from `@opencode/plugin`, so the same code can run
inside the plugin or as its own process.

**A. In-plugin listener (default).** `src/index.ts` starts it when OpenCode loads
the plugin. Nothing extra to supervise, but it dies with the OpenCode service.

**B. Sidecar.** A separate process, same code, own port — survives an OpenCode
restart and can run on another host:

```sh
bun bin/serve.ts --root ~/Projects --port 9464
bun bin/serve.ts --help
```

Both bind `127.0.0.1:9464` by default, so **run one or the other, or give the
sidecar `--port`**. A second listener fails with a message that says exactly that.

| | A (in-plugin) | B (sidecar) |
| --- | --- | --- |
| Survives OpenCode restart | no | yes |
| Extra process to supervise | no | yes (systemd/docker/…) |
| Shares the plugin's memory cache | yes | no |
| Can serve a different machine | no | yes (bind `0.0.0.0` + your own network controls) |

## Audit (read-only)

The plugin also checks whether the plan followed its own protocol. It computes the
orchestrator's 11 gate conditions from the ledger, plus drift between readings.

**Nothing is enforced.** The audit never blocks, edits or re-runs anything, and
never writes into `.orchestration/`.

Drift (DR1–DR3) only decides once two **stable** readings exist: the history moved
to schema v2, older files are ignored, and a recording is skipped when `state.md`
changed between two reads — a torn ledger must not become the baseline.

### States

| state | meaning |
| --- | --- |
| `pass` | the condition was read and holds (may carry `m` advisories) |
| `violated` | at least one finding of severity `C` or `M` |
| `unknown` | the evidence to decide was not available — always with a reason |
| `na` | the rule does not apply to this plan yet, so it is excluded from the verdict |

`unknown` never masks a `violated`, and never colours the badge: with no local
git repositories and few `evidence/` folders, most probe rules are `unknown` here,
and turning that into alarm would train the eye to ignore it.

### Rules

| id | sev | what it checks |
| --- | --- | --- |
| G1 | C | approved deliverable has a build/gate row whose verdict says pass/green |
| G2 | C | approved deliverable has its own approve run (early close excused) |
| G3 | C | approved deliverable records a verification command |
| G4 | M | review rounds gain ground (`net >= 1`) or escalate |
| G5 | C | the two-round cap is respected unless escalated |
| G6 | M | a fix does not open twice what it closes without a revert |
| G7 | C | a certified plan has no **escalated or blocked** deliverable (partial coverage: certification records a deployed batch) |
| G8 | C | final review covered four perspectives with no open C/M |
| G9 | C | budget caps respected, reserves untouched |
| G10 | C | a certified plan has no open escalation (placeholders and settled entries filtered) |
| G11 | m | every deliverable records acceptance criteria |
| G12 | m | declared `INV-*` are referenced by a verification or a criterion |
| G13 | C | recorded commits exist in the plan's **declared** repository *(probe)* |
| G14 | M | cited `evidence/…` files exist *(probe)* |
| DR1 | C | approval came with a new round or commit |
| DR2 | M | recorded budget never decreases |
| DR3 | M | deliverable count changes only through an escalation |

Gate 4 (test quality) and gate 5 (every C/M has a fix or rebuttal) are **not
mechanised**: deciding them needs re-running code or matching free-text findings to
commits, which a read-only auditor cannot do.

### Endpoints

| route | body |
| --- | --- |
| `GET /audit` | every plan with its verdict, rules and findings (ledger + history rules, no git) |
| `GET /plan/<slug>/audit` | every rule with state + reason, findings, and the diff against the previous reading |
| `GET /plan/<slug>/history` | the stored readings (`$XDG_STATE_HOME/opencode/plan-orchestrator-panel/<slug>.json`, ring of 50, deduped by `state.md` hash) |

`/plan/<slug>` carries an `audit` field evaluated with **ledger rules only**
(`auditScope: "ledger"`): the detail read must stay cheap and git-free. Probe-backed
rules live on `/audit`.

### Metrics

```promql
plan_orchestrator_audit_rule_state{plan,rule,state}   # one series per applicable rule
plan_orchestrator_audit_findings{plan,severity}       # open findings, all severities
plan_orchestrator_audit_findings_open{plan}    # C/M only: what should wake someone
plan_orchestrator_audit_advisories{plan}       # m only: hygiene, never blocks
plan_orchestrator_audit_checks{plan}
plan_orchestrator_audit_unknown{plan}
```

Probe-backed rules (G13/G14) are excluded from the scrape on purpose: a scrape
must never wait on git. They are evaluated on **`/plan/<slug>/audit`**, which
resolves probes with a 500 ms budget per plan and memoises the answers. The
top-level `/audit` stays on ledger rules (no git), so it reports G13/G14 as absent
from its result set rather than as passing.

Two probe decisions worth knowing, both learned by measuring:

- **G13 only claims what it probed.** It requires the plan to declare a
  `Repo root`, and only then does it assert a commit is absent. Without a declared
  repository the answer is `unknown: repo-not-local` — "not in the repos I know"
  is not "does not exist".
- **G14 never accuses on an unchecked file.** The probe returns
  `{ exists, checked }`; `checked: false` means the question was never asked and
  degrades to `unknown`, because an unchecked file is not a missing file.

Alert that is actually useful:

```promql
plan_orchestrator_audit_findings{severity="C"} > 0
```

## Agreement check

`bin/check-agreement.ts` is the one agreement check the harness composition asks
for (`~/.config/opencode/HARNESS.md`, "What is missing" #2). It verifies the four
contracts that convention alone never enforced — read-only by construction (it
reads, parses and reports; never writes, restarts or spawns):

| check | what it verifies |
| --- | --- |
| `agent-roles` | the roles the orchestrator agent names (`models.*`) exist in the matrix |
| `build-agreement` | the matrix the launch preflight resolves (same resolver, `~` expanded) is the one the agent reads, and `models.build` has the `provider/model` shape |
| `ledger-parse` | every `state.md` under `.orchestration/` parses with zero warnings |
| `plugin-ids` | no plugin id resolves twice (opencode.json vs the local discovery dir — the recorded failure was a local checkout and the git spec both resolving to this panel) |

```sh
bun bin/check-agreement.ts           # human report — exit 0 when all agree, 1 otherwise
bun bin/check-agreement.ts --json    # machine-readable report
bun bin/check-agreement.ts --help    # usage + the path flags
```

Six path flags, all accepting `~` (expanded, never fed to the filesystem raw):
`--agents-dir`, `--matrix`, `--orchestration-dir`, `--config`, `--discovery-dir`,
`--npm-cache`. Defaults: `~/.config/opencode/agents`, the preflight's matrix
resolver, `~/Projects/.orchestration`, `~/.config/opencode/opencode.json`,
`~/.config/opencode/plugins`, `~/.cache/opencode/npm`.

**Known-failing baseline (real corpus, 2026-12-31): exit 1, 41 findings** — parse
warnings across **20 of the 30** slugs are pre-existing ledger drift (wrong cell
counts, missing budget sections, unlinked ledger headings), recorded before this
check existed. The harness-agreement ledger's Follow-ups names the normalization
plan for those 20 ledgers, and this check becomes the verification that
normalization worked: exit 0 when the corpus is clean. A failure on a real
config file is a finding to report, not a reason to weaken the check.

## Metrics

| Metric | Type | Labels |
| --- | --- | --- |
| `plan_orchestrator_plans` | gauge | — |
| `plan_orchestrator_plan_info` | gauge (always 1) | `plan`, `title`, `branch`, `coordinator`, `plan_ref` |
| `plan_orchestrator_plan_last_updated_timestamp_seconds` | gauge | `plan` |
| `plan_orchestrator_deliverables` | gauge | `plan` |
| `plan_orchestrator_deliverables_approved` | gauge | `plan` |
| `plan_orchestrator_progress_ratio` | gauge | `plan` |
| `plan_orchestrator_tasks` | gauge | `plan`, `status` (zero series emitted) |
| `plan_orchestrator_task_info` | gauge (always 1) | `plan`, `id`, `status`, `goal`, `builder` |
| `plan_orchestrator_review_rounds_recorded` | gauge | `plan` |
| `plan_orchestrator_final_review_rounds` | gauge | `plan` |
| `plan_orchestrator_commits` | gauge | `plan` |
| `plan_orchestrator_open_escalations` | gauge | `plan` |
| `plan_orchestrator_budget_cap` | gauge | `plan`, `unit` |
| `plan_orchestrator_budget_used` | gauge | `plan`, `unit` |
| `plan_orchestrator_budget_remaining` | gauge | `plan`, `unit` |
| `plan_orchestrator_parse_warnings` | gauge | `plan` |
| `plan_orchestrator_scrape_duration_seconds` | gauge | — |
| `plan_orchestrator_scrape_timestamp_seconds` | gauge | — |
| `plan_orchestrator_scrapes_total` | counter | — |

Budget rows whose value is a formula (`6D+18`) are exported only as the literal
string inside `/plan/<slug>`; they are skipped in the gauge families so no
invented number reaches a dashboard.

### Prometheus

```yaml
scrape_configs:
  - job_name: opencode-plans
    static_configs:
      - targets: ["127.0.0.1:9464"]
```

Useful queries:

```promql
# progress of every plan
plan_orchestrator_progress_ratio

# deliverables still open across all plans
sum by (plan) (plan_orchestrator_tasks{status=~"pending|in_progress"})

# budget burn
plan_orchestrator_budget_used / plan_orchestrator_budget_cap

# plans needing a decision
plan_orchestrator_open_escalations > 0
```

## Development

```sh
bun test                                  # parser + exposition regressions
bun build src/tui.tsx --external solid-js --external "solid-js/*" \
  --external "@opencode/plugin/tui"       # syntax check for the panel
bun build src/index.ts --target node --external "@opencode/plugin"
```
