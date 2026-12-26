/**
 * Whether the Claude Code executable that runs Meridian's turns knows a model.
 *
 * The SDK has no such question. `Query.supportedModels()` lists aliases and
 * the newest model of each tier, so a model missing from it may still be
 * known. Asked with `options.model` naming the model, though, the list has a
 * row for it, and that row names a known model properly ("Opus 5.5") and an
 * unknown one by its bare id - or, for the Fable tier, by the tier's newest
 * model. Recorded answers: `src/__tests__/fixtures/sdk-model-answers.json`;
 * policy: profiles-routing.spec.md, "A model Meridian has no entry for".
 *
 * A question starts one Claude Code process, without a login, a network or
 * inference.
 */

import { spawn } from "node:child_process"
import { statSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { query, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import { z } from "zod"
import { claudeLog } from "../logger"
import { normalizeClaudeModelId } from "../claudeModelId"

/** The binary is over 200 MB; a cold start on a loaded host was measured at 15-40 s (models.ts). */
const QUESTION_TIMEOUT_MS = 90_000
const KILL_AFTER_MS = 2_000

const modelRows = z.array(z.object({
  value: z.string(),
  /** Sent since some release between 2.1.141 and 2.1.332; the SDK's types do not declare it. */
  resolvedModel: z.string().optional(),
  displayName: z.string(),
  description: z.string(),
}))
type ModelRow = z.infer<typeof modelRows>[number]

/** `claude-opus-5-7` is family "opus", version "5.7"; undefined when the id lacks either. */
function modelName(id: string): { readonly family: string; readonly version: string } | undefined {
  const words = id.split("-").slice(1)
  const family = words.filter(word => !/^\d+$/.test(word)).join(" ")
  const version = words.filter(word => /^\d+$/.test(word)).join(".")
  return family && version ? { family, version } : undefined
}

/** Whether the row's text names this very model: its family beside its own version, in either order. */
function rowNames(row: ModelRow, id: string): boolean {
  const name = modelName(id)
  if (!name) return false
  const version = name.version.replaceAll(".", "\\.")
  return new RegExp(`(?<![\\w.])(?:${name.family} ${version}|${version} ${name.family})(?!\\w|\\.\\d)`, "i")
    .test(`${row.displayName} ${row.description}`)
}

/**
 * What the rows of a question about `id` say: known, not known, or null when
 * they cannot settle it. The text is display text that Anthropic may reword,
 * so it counts only while an alias row still names the model it resolves to.
 */
export function readModelAnswer(rows: unknown, id: string): boolean | null {
  const parsed = modelRows.safeParse(rows)
  if (!parsed.success) return null
  const own = parsed.data.find(row => normalizeClaudeModelId(row.value) === id)
  const aliases = parsed.data.flatMap(row => row !== own && row.value !== "default" && row.resolvedModel
    ? [{ row, model: normalizeClaudeModelId(row.resolvedModel) }] : [])
  if (!aliases.some(({ row, model }) => rowNames(row, model))) return null
  if (aliases.some(({ model }) => model === id)) return true
  if (!own || !modelName(id)) return null
  return rowNames(own, id)
}

/** An id of the same family that no release will use: it must read as unknown for the answer about `id` to count. */
export function inventedSibling(id: string): string | undefined {
  const name = modelName(id)
  return name && `claude-${name.family.replaceAll(" ", "-")}-99-9`
}

/** Never sends a message, so nothing is ever inferred; ends when the question is over. */
async function* silentPrompt(over: Promise<void>): AsyncGenerator<SDKUserMessage> {
  await over
}

/** The rows Claude Code lists when asked with `model` chosen. Returns only once its process and its directory are gone. */
export async function listSdkModels(executable: string, model: string, signal: AbortSignal): Promise<unknown> {
  const directory = await mkdtemp(join(tmpdir(), "meridian-model-question-"))
  let over!: () => void
  const finished = new Promise<void>(resolve => { over = resolve })
  let exited: Promise<void> = Promise.resolve()
  let kill: (force: boolean) => void = () => {}
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(QUESTION_TIMEOUT_MS)])
  // An allowlist: no login, endpoint or proxy of this host or profile reaches the child.
  const env: Options["env"] = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: directory, USERPROFILE: directory, CLAUDE_CONFIG_DIR: directory, TMPDIR: directory, TEMP: directory, TMP: directory,
    ANTHROPIC_API_KEY: "made-up-by-meridian", ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  }
  try {
    deadline.throwIfAborted()
    const question = query({
      prompt: silentPrompt(finished),
      options: {
        pathToClaudeCodeExecutable: executable, model, env, cwd: directory, settingSources: [], persistSession: false,
        spawnClaudeCodeProcess: ({ command, args, cwd, env: childEnv }) => {
          const child = spawn(command, args, { cwd, env: childEnv, stdio: ["pipe", "pipe", "ignore"], windowsHide: true })
          exited = new Promise(resolve => {
            child.once("exit", () => resolve())
            child.on("error", () => { if (child.pid === undefined) resolve() })
          })
          // A child that ends first closes the pipe; its exit already says so.
          child.stdin.on("error", () => undefined)
          kill = force => { if (child.exitCode === null && child.signalCode === null) child.kill(force ? "SIGKILL" : "SIGTERM") }
          return child
        },
      },
    })
    try {
      return await new Promise((resolve, reject) => {
        deadline.addEventListener("abort", () => reject(deadline.reason), { once: true })
        question.supportedModels().then(resolve, reject)
      })
    } finally {
      over()
      question.close()
    }
  } finally {
    kill(false)
    const force = setTimeout(() => kill(true), KILL_AFTER_MS)
    await exited
    clearTimeout(force)
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

export interface SdkModelKnowledge {
  /** The version of the Claude Code executable turns run on now, or null when it cannot be read. */
  version(signal: AbortSignal): Promise<string | null>
  /** Whether that executable knows `id`, and which version said so; null when it could not be asked. */
  knows(id: string, signal: AbortSignal): Promise<{ readonly version: string; readonly known: boolean } | null>
}

export interface SdkModelKnowledgeDeps {
  readonly resolveExecutable: (signal: AbortSignal) => Promise<string>
  readonly readVersion: (executable: string, signal: AbortSignal) => Promise<string | null>
  readonly listModels?: typeof listSdkModels
}

export function createSdkModelKnowledge(deps: SdkModelKnowledgeDeps): SdkModelKnowledge {
  const listModels = deps.listModels ?? listSdkModels
  // Reading a version starts a process, so it is read again only when the file changed.
  let identified: { readonly path: string; readonly stamp: string; readonly version: string } | undefined
  /** `version family` pairs whose invented model read as unknown. */
  const trusted = new Set<string>()

  const identify = async (signal: AbortSignal) => {
    try {
      const path = await deps.resolveExecutable(signal)
      const file = statSync(path)
      const stamp = `${file.dev}:${file.ino}:${file.size}:${file.mtimeMs}`
      if (identified?.path === path && identified.stamp === stamp) return identified
      const version = await deps.readVersion(path, signal)
      identified = version === null ? undefined : { path, stamp, version }
      return identified
    } catch (error) {
      claudeLog("sdk_models.no_executable", { error: error instanceof Error ? error.message : String(error) })
      return undefined
    }
  }

  return {
    version: async signal => (await identify(signal))?.version ?? null,
    async knows(id, signal) {
      const executable = await identify(signal)
      if (!executable) return null
      const { path, version } = executable
      try {
        const known = readModelAnswer(await listModels(path, id, signal), id)
        const invented = inventedSibling(id)
        const control = `${version} ${invented}`
        if (known !== null && invented && !trusted.has(control)
          && readModelAnswer(await listModels(path, invented, signal), invented) === false) trusted.add(control)
        if (known !== null && (!invented || trusted.has(control))) return { version, known }
        claudeLog("sdk_models.unreadable", { model: id, version })
        return null
      } catch (error) {
        claudeLog("sdk_models.failed", { model: id, version, error: error instanceof Error ? error.message : String(error) })
        return null
      }
    },
  }
}
