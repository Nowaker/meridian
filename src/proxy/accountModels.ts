/**
 * The Claude models one account may use, as Anthropic lists them for its own
 * credential (`GET /v1/models`).
 *
 * Accounts differ: a Team account lists models a personal Max account does
 * not (Claude Mythos), so a client choosing a model for a pinned profile needs
 * that account's own list rather than Meridian's static one. Cached per
 * profile for ten minutes because the list changes approximately never and
 * clients read it on every start. Policy and contract: profiles-routing.spec.md,
 * "A pinned model list is that account's own".
 *
 * Leaf module: no imports from server.ts or session/. The credential never
 * leaves the request headers; nothing here logs or returns it.
 */

import { z } from "zod"
import { createHash } from "node:crypto"
import { findClaudeModel } from "../claudeModelId"
import { claudeLog } from "../logger"
import { BASE_CONTEXT, claudeModelEntry } from "./claudeModels"
import { oauthUserAgent } from "./oauthUsage"
import type { ModelCapabilities, OpenAiModel } from "./openai"

const MODELS_URL = "https://api.anthropic.com/v1/models?limit=1000"
const OAUTH_BETA_HEADER = "oauth-2025-04-20"
const ANTHROPIC_VERSION = "2023-06-01"
export const ACCOUNT_MODELS_TTL_MS = 10 * 60_000
/** Floor between two attempts for a profile whose last one failed. */
const FAILURE_RETRY_AFTER_MS = 60_000

const anthropicModel = z.object({
  id: z.string().min(1),
  display_name: z.string().optional(),
  created_at: z.string().optional(),
  max_input_tokens: z.number().int().positive().optional(),
  max_tokens: z.number().int().positive().optional(),
  capabilities: z.record(z.string(), z.unknown()).optional(),
})
const anthropicModelList = z.object({ data: z.array(anthropicModel).min(1) })
const modelCapability = z.object({ supported: z.literal(true) }).passthrough()

export type AnthropicModel = z.infer<typeof anthropicModel>

/** One `/v1/models` entry for an account: the static shape plus its output limit. */
export interface AccountModel extends Omit<OpenAiModel, "capabilities"> {
  max_output_tokens?: number
  capabilities?: ModelCapabilities | Record<string, unknown>
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

interface CacheEntry {
  readonly models: AnthropicModel[] | null
  readonly at: number
  readonly tokenDigest?: string
}

/** Why the last read of a profile's list failed: `no_credential`, `upstream_error` (with its status), `malformed` or `request_failed`. */
export interface AccountModelsFailure {
  readonly reason: string
  readonly status?: number
}

const cache = new Map<string, CacheEntry>()
/** The last list each profile answered, kept when a later read fails or the cache entry expires. */
const lastListed = new Map<string, readonly AnthropicModel[]>()
const inflight = new Map<string, Promise<AnthropicModel[] | null>>()
const failures = new Map<string, { readonly failure: AccountModelsFailure; readonly at: number }>()

function accountModelCacheExpired(entry: CacheEntry, now: number): boolean {
  return now - entry.at >= (entry.models ? ACCOUNT_MODELS_TTL_MS : FAILURE_RETRY_AFTER_MS)
}

export function accountModelReadDue(profile: string, now: number, tokenDigest?: string): boolean {
  const entry = cache.get(profile)
  const failure = failures.get(profile)
  if (inflight.has(profile) || (failure && now - failure.at < FAILURE_RETRY_AFTER_MS)) return false
  return !entry || accountModelCacheExpired(entry, now) || (tokenDigest !== undefined && entry.tokenDigest !== tokenDigest)
}

export interface FetchAccountModelsOpts {
  /** The profile the list belongs to. */
  readonly cacheKey: string
  /** The account's auth headers; empty when it has no usable credential. */
  readonly auth: () => Promise<Record<string, string>>
  /** Renew the credential after a 401; true when a new one was stored. */
  readonly refresh?: () => Promise<boolean>
  readonly fetchImpl?: FetchLike
  readonly now?: () => number
  /** Read past the cache (the card's Refresh). A forced read that fails keeps a list read before. */
  readonly force?: boolean
}

/**
 * The account's models, or null when they cannot be read (no credential,
 * upstream refused, malformed answer). The caller falls back to the static
 * list; null is cached for a minute so a broken account is not asked on
 * every read.
 */
export async function fetchAccountModels(opts: FetchAccountModelsOpts): Promise<AnthropicModel[] | null> {
  const now = opts.now ?? Date.now
  const cached = cache.get(opts.cacheKey)
  if (!opts.force && cached && !accountModelCacheExpired(cached, now())) return cached.models
  const pending = inflight.get(opts.cacheKey)
  if (pending) return pending
  const request = readModels(opts)
    .then(({ models, failure, tokenDigest }) => {
      if (inflight.get(opts.cacheKey) === request) {
        if (models) lastListed.set(opts.cacheKey, models)
        if (failure) failures.set(opts.cacheKey, { failure, at: now() })
        else failures.delete(opts.cacheKey)
        if (models || !opts.force || !cache.get(opts.cacheKey)?.models) cache.set(opts.cacheKey, { models, at: now(), tokenDigest })
      }
      return models
    })
    .finally(() => {
      if (inflight.get(opts.cacheKey) === request) inflight.delete(opts.cacheKey)
    })
  inflight.set(opts.cacheKey, request)
  return request
}

type AccountModelsRead = { readonly models: AnthropicModel[] | null; readonly failure?: AccountModelsFailure; readonly tokenDigest?: string }

async function readModels(opts: FetchAccountModelsOpts): Promise<AccountModelsRead> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const failed = (reason: string, status?: number, detail?: string): AccountModelsRead => {
    claudeLog("account_models.unavailable", { profile: opts.cacheKey, reason: detail ?? reason, ...(status === undefined ? {} : { status }) })
    return { models: null, failure: status === undefined ? { reason } : { reason, status } }
  }
  try {
    let auth = await opts.auth()
    if (Object.keys(auth).length === 0) return failed("no_credential")
    let response = await callModels(auth, fetchImpl)
    if (response.status === 401 && opts.refresh && await opts.refresh()) {
      auth = await opts.auth()
      if (Object.keys(auth).length === 0) return failed("no_credential", undefined, "no_credential_after_refresh")
      response = await callModels(auth, fetchImpl)
    }
    if (!response.ok) return failed("upstream_error", response.status)
    const parsed = anthropicModelList.safeParse(await response.json())
    if (!parsed.success) return failed("malformed")
    claudeLog("account_models.read", { profile: opts.cacheKey, count: parsed.data.data.length })
    const bearer = auth.Authorization
    return { models: parsed.data.data, tokenDigest: bearer?.startsWith("Bearer ") ? createHash("sha256").update(bearer.slice(7)).digest("hex") : undefined }
  } catch (err) {
    return failed("request_failed", undefined, err instanceof Error ? err.message : String(err))
  }
}

function callModels(auth: Record<string, string>, fetchImpl: FetchLike): Promise<Response> {
  return fetchImpl(MODELS_URL, {
    headers: {
      ...auth,
      ...("Authorization" in auth ? { "anthropic-beta": OAUTH_BETA_HEADER } : {}),
      "anthropic-version": ANTHROPIC_VERSION,
      Accept: "application/json",
      "User-Agent": oauthUserAgent(),
    },
    signal: AbortSignal.timeout(10_000),
  })
}

/**
 * What the account's own list says about `model`, from memory: undefined when
 * the list was never read or does not name it. An old list is used too; what
 * it says about a model does not change, and the alternative is a guess.
 */
export function listedAccountModel(profile: string, model: string): AnthropicModel | undefined {
  const models = lastListed.get(profile) ?? []
  const found = findClaudeModel(model, models.map(({ id }) => id))
  return found?.exact ? models.find(({ id }) => id === found.id) : undefined
}

/**
 * Map the account's models to Meridian's `/v1/models` entries. The account's
 * own limits win. A model the static list names keeps its static capabilities;
 * any other has the account's. What Anthropic leaves out comes from the static
 * entry of the model, or of its nearest relative there (claudeModelId.ts).
 */
export function toAccountModelList(
  models: readonly AnthropicModel[],
  staticModels: readonly OpenAiModel[],
  opts: { readonly disable1mContext: boolean; readonly now: number },
): AccountModel[] {
  const staticIds = staticModels.map(model => model.id)
  return models.map((model): AccountModel => {
    const found = findClaudeModel(model.id, staticIds)
    const relative = found && staticModels.find(({ id }) => id === found.id)
    const staticModel = found?.exact ? relative : undefined
    const createdMs = model.created_at ? Date.parse(model.created_at) : Number.NaN
    const window = model.max_input_tokens ?? staticModel?.context_window ?? claudeModelEntry(model.id)?.window ?? BASE_CONTEXT
    const capabilities = (relative?.id === model.id ? relative.capabilities : undefined) ?? model.capabilities ?? relative?.capabilities
    return {
      id: model.id,
      object: "model",
      created: Number.isFinite(createdMs) ? Math.floor(createdMs / 1000) : opts.now,
      owned_by: "anthropic",
      display_name: model.display_name ?? staticModel?.display_name ?? model.id,
      context_window: opts.disable1mContext ? Math.min(window, BASE_CONTEXT) : window,
      ...(model.max_tokens === undefined ? {} : { max_output_tokens: model.max_tokens }),
      ...(capabilities === undefined ? {} : { capabilities }),
    }
  })
}

/** When the profile's list in use was read (null when none is), and why the last read failed (null after a success). */
export function accountModelsState(cacheKey: string): { listedAt: number | null; failure: AccountModelsFailure | null } {
  const entry = cache.get(cacheKey)
  return { listedAt: entry?.models ? entry.at : null, failure: failures.get(cacheKey)?.failure ?? null }
}

export function accountOffersModelEffort(profile: string, route: { readonly model: string; readonly variant: string }, evidence: { readonly now: number; readonly tokenDigest: string }): boolean {
  return accountModelEffortValidUntil(profile, route, evidence) !== undefined
}

export function accountModelEffortValidUntil(profile: string, route: { readonly model: string; readonly variant: string }, evidence: { readonly now: number; readonly tokenDigest: string }): number | undefined {
  const entry = cache.get(profile)
  const { now, tokenDigest } = evidence
  if (!entry?.models || entry.tokenDigest !== tokenDigest || inflight.has(profile) || failures.has(profile) || now < entry.at || now - entry.at >= ACCOUNT_MODELS_TTL_MS) return
  const capability = entry.models.find(item => item.id === route.model)?.capabilities?.effort
  const support = modelCapability.safeParse(capability)
  if (support.success && modelCapability.safeParse(support.data[route.variant]).success) return entry.at + ACCOUNT_MODELS_TTL_MS
}

/** Forget one profile's list (a new login may be another account), or all of them. */
export function clearAccountModels(cacheKey?: string): void {
  if (cacheKey === undefined) {
    cache.clear()
    inflight.clear()
    failures.clear()
    lastListed.clear()
    return
  }
  cache.delete(cacheKey)
  inflight.delete(cacheKey)
  failures.delete(cacheKey)
  lastListed.delete(cacheKey)
}
