/**
 * Resume intents: a plan or deliverable queued for the orchestrator.
 *
 * The panel is a reader, not a coordinator: it cannot hand a plan to an agent,
 * choose an agent or spend a budget. What it can do usefully is write down *what*
 * to resume and the exact prompt that resumes it, so the operator (or the
 * coordinator session) picks it up deliberately.
 *
 * Intents live in the plugin's own state directory, never in `.orchestration/`.
 */

import { mkdir, readdir, readFile, writeFile, rename } from "node:fs/promises"
import { join } from "node:path"
import { historyDir } from "./history.ts"
import type { PlanSnapshot, PlanTask } from "./state.ts"

export interface ResumeIntent {
  readonly slug: string
  /** Deliverable to resume from; absent means the plan as a whole. */
  readonly deliverable?: string
  readonly title: string
  /** Ready-to-send prompt that resumes the work under the protocol. */
  readonly prompt: string
  readonly at: number
}

export function intentDir(): string {
  return join(historyDir(), "intents")
}

export function intentPath(slug: string): string {
  return join(intentDir(), `${slug}.json`)
}

/**
 * The file to hand to an annotation UI for this plan.
 *
 * `PLAN.md` is the plan itself — the thing the operator wants to review or amend;
 * `state.md` is only the ledger, used when no plan file was recorded.
 */
export function annotateTarget(plan: PlanSnapshot): { path: string; label: string } | undefined {
  if (plan.planFile) return { path: plan.planFile, label: "PLAN.md" }
  if (plan.stateFile) return { path: plan.stateFile, label: "state.md" }
  return undefined
}

/** The next deliverable that is not approved, in backlog order. */
export function nextDeliverable(plan: PlanSnapshot): PlanTask | undefined {
  return plan.tasks.find((task) => task.status !== "approved")
}

/**
 * Builds the prompt that resumes one deliverable.
 *
 * It names the plan, the deliverable, its recorded goal and status, so the
 * orchestrator starts from the ledger instead of from memory.
 */
export function resumePrompt(plan: PlanSnapshot, task?: PlanTask): string {
  const stateFile = plan.stateFile ?? `${plan.directory}/state.md`
  // Same source `annotateTarget` uses; deriving it again from the directory was a
  // second truth that could name a file which is not the plan.
  const planFile = plan.planFile ?? `${plan.directory}/PLAN.md`
  const planDirectory = plan.directory

  if (!task) {
    const next = nextDeliverable(plan)
    return [
      `Retoma o plano \`${plan.slug}\` (${plan.title}).`,
      `Estado atual: ${plan.approved}/${plan.deliverables} deliverables aprovados.`,
      next ? `Próximo deliverable por tratar: ${next.id} — ${next.goal} (${next.status}).` : "Todos os deliverables estão aprovados; falta fecho/certificação.",
      `Lê \`${planFile}\` e \`${stateFile}\` antes de agir e segue o protocolo opencode-subagent-orchestrator (decomposição, gate de evidência, rondas de review, budget do state.md). Não alteres o âmbito do plano.`,
    ].join("\n")
  }

  return [
    `Retoma o deliverable ${task.id} do plano \`${plan.slug}\` (${plan.title}).`,
    `Estado registado: ${task.status} — "${task.statusRaw}".`,
    `Objetivo: ${task.goal}`,
    task.builder ? `Builder previsto: ${task.builder}.` : "",
    task.verification ? `Verificação registada: ${task.verification}` : "",
    task.acceptanceCriteria ? `Critérios de aceitação: ${task.acceptanceCriteria}` : "",
    `Lê \`${planFile}\` e \`${stateFile}\` antes de agir. Continua a partir do estado registado, com gate de evidência no SHA exato e sem reabrir deliverables já aprovados.`,
  ]
    .filter((line) => line.length > 0)
    .join("\n")
}

/** Writes the intent atomically, so a reader never sees a half file. */
export async function writeIntent(intent: ResumeIntent): Promise<string> {
  await mkdir(intentDir(), { recursive: true })
  const path = intentPath(intent.slug)
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify(intent, null, 2), "utf8")
  await rename(temporary, path)
  return path
}

export async function readIntent(slug: string): Promise<ResumeIntent | undefined> {
  try {
    return JSON.parse(await readFile(intentPath(slug), "utf8")) as ResumeIntent
  } catch {
    return undefined
  }
}

/** Every queued intent, newest first; used to show what is waiting. */
export async function listIntents(): Promise<ResumeIntent[]> {
  let names: string[] = []
  try {
    names = (await readdir(intentDir())).filter((name) => name.endsWith(".json"))
  } catch {
    return []
  }

  const intents: ResumeIntent[] = []
  for (const name of names) {
    try {
      intents.push(JSON.parse(await readFile(join(intentDir(), name), "utf8")) as ResumeIntent)
    } catch {
      // an unreadable intent is not worth failing the panel over
    }
  }
  return intents.sort((left, right) => right.at - left.at)
}

/** Removes a queued intent (once the operator has picked it up). */
export async function clearIntent(slug: string): Promise<void> {
  const { rm } = await import("node:fs/promises")
  await rm(intentPath(slug), { force: true })
}
