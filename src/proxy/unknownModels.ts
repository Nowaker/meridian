/**
 * Claude models Meridian has no entry for: when each was first seen, whether
 * the Claude Code executable knows it, and what a person decided about it.
 *
 * Fed by account model catalogs and by answers Anthropic gave, never by what a
 * request merely names. Questions to the executable run one at a time in the
 * background; no caller waits for one. Policy and contract:
 * profiles-routing.spec.md, "A model Meridian has no entry for".
 *
 * No imports from server.ts or session/.
 */

import { z } from "zod"
import { claudeLog } from "../logger"
import { isClaudeModelId, normalizeClaudeModelId } from "../claudeModelId"
import { claudeModelEntry } from "./claudeModels"
import { createJsonStore } from "./jsonStore"
import type { SdkModelKnowledge } from "./sdkModelKnowledge"

/** Advertised in `GET /settings/api/routing` `capabilities`. */
export const UNKNOWN_MODELS_CAPABILITY = "unknown-models-v1"
/** `error.code` of a request for a withheld model. */
export const MODEL_WITHHELD_CODE = "model_withheld"

const modelDecision = z.enum(["use", "withhold"])
export type ModelDecision = z.infer<typeof modelDecision>
export const modelDecisionBody = z.object({ decision: modelDecision })

const storedModel = z.object({
  /** Epoch ms, like `decidedAt`. */
  firstSeenAt: z.number(),
  /** The last answer and the executable version that gave it; null before the first. */
  answer: z.object({ version: z.string(), known: z.boolean() }).nullable(),
  decision: modelDecision.nullable(),
  decidedAt: z.number().optional(),
})
const storedModels = z.object({ models: z.record(z.string(), storedModel) })
type StoredModel = z.infer<typeof storedModel>

export interface UnknownModel {
  readonly id: string
  /** Null while the executable in use has not been asked or could not answer. */
  readonly knownToSdk: boolean | null
  /** Epoch ms, like `decidedAt`. */
  readonly firstSeenAt: number
  readonly decision: ModelDecision | null
  readonly decidedAt?: number
}

/** Far above what Anthropic releases between two Meridian updates; a faulty catalog must not grow the file without end. */
const MAX_MODELS = 200
const RETRY_FIRST_MS = 60_000
const RETRY_MAX_MS = 6 * 60 * 60_000
/** A listed model that stays in use looks this often whether the executable was replaced. */
const RECHECK_MS = 10 * 60_000
/** How long the list waits for the executable's version, which a cold start can hold up for much longer. */
const VERSION_WAIT_MS = 2_000

const store = createJsonStore<z.infer<typeof storedModels>>("unknown-models.json", raw => storedModels.safeParse(raw).data, () => ({ models: {} }))

function writeModels(models: Record<string, StoredModel>): boolean {
  if (store.write({ models })) return true
  store.forget()
  return false
}

/** For tests, which replace the file. */
export function forgetUnknownModelsForTests(): void {
  store.forget()
}

const hasClaudeModelEntry = (id: string): boolean => claudeModelEntry(id)?.exact === true

/** The entries for models Meridian still has none of its own for. */
function entries(): Record<string, StoredModel> {
  return Object.fromEntries(Object.entries(store.read().models).filter(([id]) => !hasClaudeModelEntry(id)))
}

export interface UnknownModels {
  /** Models a catalog listed or Anthropic answered as. Cheap when they are all known. */
  notice(models: Iterable<string>): void
  /** Whether Anthropic is known to have this model: an account's catalog lists it, or it has answered. */
  listed(model: string): boolean
  /** Whether requests for this model are refused and lists leave it out. */
  withheld(model: string): boolean
  /** `sdkVersion` is the version of the Claude Code executable asked, "unknown" when it cannot be read. */
  list(): Promise<{ sdkVersion: string; models: UnknownModel[] }>
  /** The changed entry, or why nothing changed. */
  decide(model: string, decision: ModelDecision): UnknownModel | "not_listed" | "known_to_sdk" | "not_saved"
  /** Ask the executable about every model it has not answered for, in the background. */
  ask(): void
  /** Settles once no question is running, for tests and shutdown. */
  idle(): Promise<void>
  close(): Promise<void>
}

export interface UnknownModelsDeps {
  readonly knowledge: SdkModelKnowledge
  readonly now?: () => number
  /** Run `callback` once after `ms`; answers how to cancel it. */
  readonly later?: (callback: () => void, ms: number) => () => void
}

function unrefTimeout(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms)
  timer.unref?.()
  return () => clearTimeout(timer)
}

export function createUnknownModels({ knowledge, now = Date.now, later = unrefTimeout }: UnknownModelsDeps): UnknownModels {
  const closing = new AbortController()
  let running: Promise<void> | undefined
  let askAgain = false
  let askedAt = Number.NEGATIVE_INFINITY
  let currentVersion: string | null = null
  let cancelRetry: (() => void) | undefined
  /** Questions that got no answer, by model; the empty key is the executable's own version. */
  const retries = new Map<string, { readonly version: string | null; readonly failures: number; readonly at: number }>()

  const view = (id: string, model: StoredModel, version: string | null): UnknownModel => ({
    id,
    knownToSdk: model.answer?.known ? true : model.answer && model.answer.version === version ? false : null,
    firstSeenAt: model.firstSeenAt,
    decision: model.decision,
    ...(model.decidedAt === undefined ? {} : { decidedAt: model.decidedAt }),
  })

  /** Models still to ask this version about: a yes stands, a no only for the version that said it. */
  const unanswered = (version: string | null) => Object.entries(entries())
    .filter(([, { answer }]) => !answer?.known && (answer === null || answer.version !== version)).map(([id]) => id)

  const readVersion = async (): Promise<string | null> => currentVersion = await knowledge.version(closing.signal)

  const waiting = (key: string, version: string | null): boolean => {
    const retry = retries.get(key)
    return retry !== undefined && retry.version === version && now() < retry.at
  }

  const failed = (key: string, version: string | null): void => {
    const last = retries.get(key)
    const failures = last?.version === version ? last.failures + 1 : 1
    retries.set(key, { version, failures, at: now() + Math.min(RETRY_FIRST_MS * 4 ** (failures - 1), RETRY_MAX_MS) })
  }

  const askAll = async (): Promise<void> => {
    if (unanswered(null).length === 0 || waiting("", null)) return
    const version = await readVersion()
    if (closing.signal.aborted) return
    if (version === null) failed("", null)
    else retries.delete("")
    for (const id of version === null ? [] : unanswered(version)) {
      if (waiting(id, version)) continue
      const answer = await knowledge.knows(id, closing.signal)
      if (closing.signal.aborted) return
      if (!answer) {
        failed(id, version)
        continue
      }
      const models = entries()
      const model = models[id]
      if (!model) {
        retries.delete(id)
        continue
      }
      // A withheld model the executable has learned is an ordinary one again.
      const lifted = answer.known && model.decision === "withhold"
      if (lifted) claudeLog("unknown_models.withhold_ended", { model: id, version: answer.version })
      if (!writeModels({ ...models, [id]: lifted ? { firstSeenAt: model.firstSeenAt, answer, decision: null } : { ...model, answer } })) {
        failed(id, version)
        continue
      }
      retries.delete(id)
      claudeLog("unknown_models.answered", { model: id, ...answer })
    }
    cancelRetry?.()
    // Only what is still open: a model answered or dropped meanwhile must not wake this again.
    const next = Math.min(...(version === null ? [""] : unanswered(version)).map(key => retries.get(key)?.at ?? Number.POSITIVE_INFINITY))
    cancelRetry = Number.isFinite(next) ? later(ask, Math.max(0, next - now())) : undefined
  }

  function ask(): void {
    if (closing.signal.aborted) return
    if (running) {
      askAgain = true
      return
    }
    askedAt = now()
    running = askAll()
      .catch((error: unknown) => { claudeLog("unknown_models.ask_failed", { error: error instanceof Error ? error.message : String(error) }) })
      .finally(() => {
        running = undefined
        if (!askAgain) return
        askAgain = false
        ask()
      })
  }

  const idle = async (): Promise<void> => {
    while (running) await running
  }

  return {
    notice(models) {
      const fresh = new Set([...models].map(normalizeClaudeModelId).filter(id => isClaudeModelId(id) && !hasClaudeModelEntry(id)))
      if (fresh.size === 0) return
      const current = entries()
      for (const id of fresh) if (Object.hasOwn(current, id)) fresh.delete(id)
      if (fresh.size === 0) {
        if (now() - askedAt >= RECHECK_MS) ask()
        return
      }
      if (Object.keys(current).length + fresh.size > MAX_MODELS) return
      for (const id of fresh) current[id] = { firstSeenAt: now(), answer: null, decision: null }
      // Unsaved, it would look new again on the next answer and start a question for each.
      if (!writeModels(current)) return
      claudeLog("unknown_models.seen", { models: [...fresh] })
      ask()
    },
    listed(model) {
      return Object.hasOwn(entries(), normalizeClaudeModelId(model))
    },
    withheld(model) {
      const id = normalizeClaudeModelId(model)
      if (!isClaudeModelId(id) || hasClaudeModelEntry(id)) return false
      const { models } = store.read()
      return Object.hasOwn(models, id) && models[id]?.decision === "withhold"
    },
    async list() {
      let stopWaiting = () => {}
      const version = await Promise.race([
        readVersion(),
        new Promise<null>(resolve => { stopWaiting = later(() => resolve(null), VERSION_WAIT_MS) }),
      ])
      stopWaiting()
      ask()
      return { sdkVersion: version ?? "unknown", models: Object.entries(entries()).map(([id, model]) => view(id, model, version)) }
    },
    decide(model, decision) {
      const id = normalizeClaudeModelId(model)
      const models = entries()
      const current = Object.hasOwn(models, id) ? models[id] : undefined
      if (!current) return "not_listed"
      if (decision === "withhold" && current.answer?.known) return "known_to_sdk"
      const decided: StoredModel = { ...current, decision, decidedAt: now() }
      if (!writeModels({ ...models, [id]: decided })) return "not_saved"
      claudeLog("unknown_models.decided", { model: id, decision })
      return view(id, decided, currentVersion)
    },
    ask,
    idle,
    async close() {
      closing.abort(new Error("Meridian is shutting down"))
      cancelRetry?.()
      await idle()
    },
  }
}
