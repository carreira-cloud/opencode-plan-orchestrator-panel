/**
 * Probe resolution for the rules that need the outside world.
 *
 * Git and filesystem answers are expensive and can hang, so everything here is
 * bounded: answers are memoised, and a whole plan gets a wall-clock budget. When
 * the budget runs out the answer becomes `unknown`, never `violated` — a slow
 * disk must not accuse a plan.
 */

import { execFile } from "node:child_process"
import { readdir, stat } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { promisify } from "node:util"
import type { PlanSnapshot } from "./state.ts"
import { ORCHESTRATION_DIRNAME, extractSha } from "./state.ts"
import type { ResolvedProbes } from "./audit.ts"

const run = promisify(execFile)

const GIT_TIMEOUT_MS = 3000
const REPO_CACHE_MS = 60_000
const FILE_CACHE_MS = 60_000
const DEFAULT_BUDGET_MS = 500
const MAX_REPOS = 12
const MAX_SHAS = 12

export interface ProbeOptions {
  /** Repository root that owns `.orchestration/`. */
  readonly root: string
  /** Wall-clock budget for one plan's probe phase. */
  readonly budgetMs?: number
  /**
   * Probe families the caller's rules actually need. Git is skipped when `sha`
   * is absent, which keeps a file-only audit from spawning git at all.
   */
  readonly needs?: readonly ("sha" | "file")[]
}

/** `budget` means the plan's probe phase ran out of time before asking. */
type ShaAnswer = "yes" | "no" | "unavailable" | "timeout" | "budget"

/**
 * Sha answers, memoised with a TTL.
 *
 * Without expiry a single `no` (exit 128 from a repo that had not been fetched yet)
 * would stick for the process lifetime and keep G13 red until OpenCode restarted.
 */
const shaCache = new Map<string, { answer: ShaAnswer; at: number }>()
const SHA_CACHE_MS = 60_000
const SHA_CACHE_MAX = 500
const fileCache = new Map<string, { exists: boolean; at: number }>()
let repoCache: { root: string; at: number; repos: string[] } | undefined

/** Git repositories near the plans, used when the ledger does not name one. */
async function discoverRepos(root: string): Promise<string[]> {
  const now = Date.now()
  if (repoCache && repoCache.root === root && now - repoCache.at < REPO_CACHE_MS) return repoCache.repos

  const repos: string[] = []
  const consider = async (directory: string) => {
    try {
      const info = await stat(join(directory, ".git"))
      if (info) repos.push(directory)
    } catch {
      // not a repository
    }
  }

  await consider(root)

  let entries: Awaited<ReturnType<typeof readdir>> = []
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    entries = []
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === ORCHESTRATION_DIRNAME) continue
    if (repos.length >= MAX_REPOS) break
    const child = join(root, entry.name)
    await consider(child)
    // One level deeper covers monorepos that keep repositories in subfolders.
    let nested: Awaited<ReturnType<typeof readdir>> = []
    try {
      nested = await readdir(child, { withFileTypes: true })
    } catch {
      nested = []
    }
    for (const inner of nested) {
      if (repos.length >= MAX_REPOS) break
      if (!inner.isDirectory() || inner.name.startsWith(".")) continue
      await consider(join(child, inner.name))
    }
  }

  repoCache = { root, at: now, repos }
  return repos
}

/**
 * Maps an `execFile` failure to a probe answer.
 *
 * Exported because the mapping is the part that is easy to get wrong: a timeout
 * arrives as `code: null` with `killed: true`, so looking for an `ETIMEDOUT` code
 * never matches, and `git cat-file -e` reports a missing object as exit 128.
 */
export function classifyGitError(failure: unknown): ShaAnswer {
  const error = failure as { code?: string | number | null; killed?: boolean; signal?: string | null } | null
  if (error?.killed || error?.signal) return "timeout"
  if (error?.code === 128) return "no"
  return "unavailable"
}

/** Keeps the sha cache bounded so a long session cannot grow it forever. */
function remember(key: string, answer: ShaAnswer): void {
  if (shaCache.size >= SHA_CACHE_MAX) {
    const oldest = shaCache.keys().next().value
    if (oldest !== undefined) shaCache.delete(oldest)
  }
  shaCache.set(key, { answer, at: Date.now() })
}

async function shaInRepo(repo: string, sha: string): Promise<ShaAnswer> {
  const key = `${repo}:${sha}`
  const cached = shaCache.get(key)
  if (cached && Date.now() - cached.at < SHA_CACHE_MS) return cached.answer

  try {
    await run("git", ["-C", repo, "cat-file", "-e", `${sha}^{commit}`], { timeout: GIT_TIMEOUT_MS })
    remember(key, "yes")
    return "yes"
  } catch (error) {
    const answer = classifyGitError(error)
    remember(key, answer)
    return answer
  }
}

/** Collection points a rule may ask about, drawn from the ledger. */
export function probeTargets(plan: PlanSnapshot): { shas: string[]; files: string[] } {
  const shas = new Set<string>()
  for (const row of plan.rounds) {
    if (row.kind !== "gate" && row.kind !== "approve") continue
    const sha = extractSha(row.commit)
    if (sha) shas.add(sha)
  }
  for (const row of plan.commitRows) {
    const sha = extractSha(row.sha)
    if (sha) shas.add(sha)
  }

  return { shas: Array.from(shas).slice(0, MAX_SHAS), files: [...plan.evidenceRefs] }
}

/**
 * Resolves the probe answers a plan needs, within the time budget.
 *
 * Answers not resolved before the deadline report `timeout`, which the rules
 * surface as `unknown`.
 */
export async function resolveProbes(plan: PlanSnapshot, options: ProbeOptions): Promise<ResolvedProbes> {
  const budget = options.budgetMs ?? DEFAULT_BUDGET_MS
  const needs = options.needs ?? ["sha", "file"]
  const deadline = Date.now() + budget
  const targets = probeTargets(plan)
  if (!needs.includes("sha")) targets.shas.length = 0
  if (!needs.includes("file")) targets.files.length = 0

  // A declared repository is the only place the plan's commits can be: probing a
  // shotgun of unrelated repos would "prove" absence from repositories that never
  // held the code.
  let repos: string[] = []
  if (targets.shas.length > 0) {
    if (plan.repoRoot) {
      try {
        repos = (await stat(plan.repoRoot)).isDirectory() ? [plan.repoRoot] : []
      } catch {
        repos = []
      }
    } else {
      repos = await discoverRepos(options.root)
    }
  }
  const shas = new Map<string, ShaAnswer>()
  let overBudget = false

  for (const sha of targets.shas) {
    if (Date.now() > deadline) {
      overBudget = true
      break
    }
    // "no" requires every repository to have answered definitively.
    let answer: ShaAnswer = "no"
    let definitive = 0
    let worst: ShaAnswer | undefined

    for (const repo of repos) {
      const result = await shaInRepo(repo, sha)
      if (result === "yes") {
        answer = "yes"
        break
      }
      if (result === "no") definitive += 1
      else if (!worst || result === "timeout") worst = result
    }

    if (answer !== "yes") {
      if (repos.length === 0) answer = "unavailable"
      else if (definitive < repos.length) answer = worst ?? "unavailable"
    }
    shas.set(sha, answer)
  }

  // Answers are keyed by the ledger-relative ref; the rule never rebuilds a path.
  const files = new Map<string, { exists: boolean; checked: boolean }>()
  for (const ref of targets.files) {
    // `state.md` is agent-written: `evidence/../../../etc/shadow` would turn this
    // into a file-existence oracle over the whole filesystem.
    const absoluteRef = resolve(plan.directory, ref)
    const within = relative(plan.directory, absoluteRef)
    if (within.startsWith("..") || isAbsolute(within)) continue
    if (Date.now() > deadline) {
      overBudget = true
      break
    }
    const absolute = absoluteRef
    const cached = fileCache.get(absolute)
    if (cached && Date.now() - cached.at < FILE_CACHE_MS) {
      files.set(ref, { exists: cached.exists, checked: true })
      continue
    }
    let exists = false
    try {
      exists = (await stat(absolute)).isFile()
    } catch {
      exists = false
    }
    fileCache.set(absolute, { exists, at: Date.now() })
    files.set(ref, { exists, checked: true })
  }

  return {
    sha: (sha) => shas.get(sha.replace(/[^0-9a-f]/gi, "")) ?? (overBudget ? "budget" : "unavailable"),
    // Budget exhaustion leaves a ref unresolved: `checked: false`, not "missing".
    file: (path) => files.get(path) ?? { exists: false, checked: false },
  }
}

/** Facts that identify the build this process is running. */
export interface BuildFacts {
  readonly commit: string | null
  readonly dirty: boolean | null
  readonly tag: string | null
}

const BUILD_CACHE_MS = 60_000
/**
 * Commit identity is memoised once per process; the dirty flag keeps a TTL.
 *
 * The code a process runs cannot change without a restart, so re-reading HEAD
 * after an in-place checkout would report a commit newer than the running
 * code — masking the stale-module symptom `/version` exists to close. The
 * working tree, by contrast, can change under a running process, so `dirty`
 * keeps the TTL like every other probe.
 */
let commitIdentity: Promise<{ commit: string | null; tag: string | null }> | undefined
let dirtyCache: { at: number; dirty: boolean | null } | undefined

/**
 * Identifies the build this process runs: the HEAD commit, the dirty flag and
 * the latest reachable tag of the repository the module lives in.
 *
 * The panel runs from a checkout (sidecar, development) or from a cached
 * clone; when that directory is not a git repository the facts degrade to
 * `null` instead of guessing from some parent directory.
 */
export async function describeBuild(): Promise<BuildFacts> {
  // src/core/ sits two levels below the repository root, in every install shape.
  // `import.meta.dir` rather than `node:url`: bun build's default (browser)
  // target has no `fileURLToPath` polyfill, and this repo is bun-only anyway.
  const repo = join(import.meta.dir, "..", "..")
  const git = async (args: string[]): Promise<string> => {
    const { stdout } = await run("git", ["-C", repo, ...args], { timeout: GIT_TIMEOUT_MS })
    return stdout.trim()
  }

  if (commitIdentity === undefined) {
    commitIdentity = (async () => {
      const [commit, tag] = await Promise.all([
        git(["rev-parse", "HEAD"]).catch(() => ""),
        git(["describe", "--tags", "--abbrev=0"]).catch(() => ""),
      ])
      return { commit: commit || null, tag: tag || null }
    })()
  }
  const identity = await commitIdentity

  let dirty: boolean | null
  if (dirtyCache && Date.now() - dirtyCache.at < BUILD_CACHE_MS) {
    dirty = dirtyCache.dirty
  } else {
    const porcelain = await git(["status", "--porcelain"]).catch(() => null)
    dirty = porcelain === null ? null : porcelain.length > 0
    dirtyCache = { at: Date.now(), dirty }
  }

  return { ...identity, dirty }
}
