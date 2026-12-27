/**
 * Prompt-cache keepalive as configured now, and GET/PUT
 * /settings/api/cache-keepalive to change it without a restart.
 *
 * The environment wins, then `cacheKeepalive`, which a person sets, then
 * `cacheKeepaliveSupervisor`, the default of whoever runs this instance. The
 * two are kept apart so a supervisor that writes its default again and again
 * never undoes a person's choice and can see that there is one. The contract
 * is recorded in .agents/references/api-contract.md.
 */

import { env, envIntValue } from "../env"
import { isSameOriginRequest } from "../sameOrigin"
import { loadSettings, saveSettings, type CacheKeepaliveDefault, type MeridianSettings } from "../settings"
import { CACHE_KEEPALIVE_MAX_BEATS, resolveCacheKeepaliveMaxBeats, resolveCacheKeepaliveMode, type CacheKeepaliveMode } from "./cacheKeepalive"

/** A beat keeps the cache one more hour, so this is about a day. */
export const CACHE_KEEPALIVE_BEAT_LIMITS = { min: 1, max: 24 } as const

type Source = "env" | "setting" | "supervisor" | "default"

export interface CacheKeepaliveInForce {
  readonly mode: CacheKeepaliveMode
  readonly source: Source
  readonly maxBeats: number
  readonly maxBeatsSource: Exclude<Source, "setting">
}

function isBeats(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= CACHE_KEEPALIVE_BEAT_LIMITS.min && value <= CACHE_KEEPALIVE_BEAT_LIMITS.max
}

function isDefault(value: unknown): value is CacheKeepaliveDefault {
  return typeof value === "object" && value !== null && "enabled" in value && typeof value.enabled === "boolean" && "maxBeats" in value && isBeats(value.maxBeats)
}

/** Read on every turn and every scheduler tick, so a change applies at once. */
export function cacheKeepaliveInForce(settings: MeridianSettings = loadSettings()): CacheKeepaliveInForce {
  const supervisor = isDefault(settings.cacheKeepaliveSupervisor) ? settings.cacheKeepaliveSupervisor : undefined
  const fromEnv = env("CACHE_KEEPALIVE")
  // Both resolve alike only when the environment decides.
  const decidedByEnv = resolveCacheKeepaliveMode(fromEnv, () => true) === resolveCacheKeepaliveMode(fromEnv, () => false)
  const saved = settings.cacheKeepalive ?? undefined
  const beats = envIntValue("CACHE_KEEPALIVE_MAX_BEATS")
  return {
    mode: resolveCacheKeepaliveMode(fromEnv, () => saved ?? supervisor?.enabled),
    source: decidedByEnv ? "env" : saved !== undefined ? "setting" : supervisor ? "supervisor" : "default",
    maxBeats: beats !== undefined ? resolveCacheKeepaliveMaxBeats(beats) : supervisor?.maxBeats ?? CACHE_KEEPALIVE_MAX_BEATS,
    maxBeatsSource: beats !== undefined ? "env" : supervisor ? "supervisor" : "default",
  }
}

export function cacheKeepaliveSettingsState() {
  const settings = loadSettings()
  return {
    ...cacheKeepaliveInForce(settings),
    cacheKeepalive: settings.cacheKeepalive ?? null,
    supervisor: isDefault(settings.cacheKeepaliveSupervisor) ? settings.cacheKeepaliveSupervisor : null,
    limits: { maxBeats: CACHE_KEEPALIVE_BEAT_LIMITS },
  }
}

/** `chatgpt` adds what the ChatGPT side keeps and did, where this instance serves it. */
export async function cacheKeepaliveSettingsResponse(request: Request, log: (line: string) => void, chatgpt?: () => object): Promise<Response> {
  const state = () => ({ ...cacheKeepaliveSettingsState(), ...(chatgpt ? { chatgpt: chatgpt() } : {}) })
  const headers = { "Cache-Control": "no-store" }
  const refuse = (status: number, error: string) => Response.json({ error }, { status, headers })
  if (request.method === "GET") return Response.json(state(), { headers })
  if (!isSameOriginRequest(request)) return refuse(403, "Cache keepalive settings require a same-origin request")
  let input: unknown
  try { input = await request.json() }
  catch { return refuse(400, "Invalid JSON") }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return refuse(400, "Settings must be a JSON object")
  const { cacheKeepalive, supervisor } = input as Record<string, unknown>
  const patch: Partial<MeridianSettings> = {}
  if (cacheKeepalive !== undefined) {
    if (cacheKeepalive !== null && typeof cacheKeepalive !== "boolean" && cacheKeepalive !== "client") {
      return refuse(400, 'cacheKeepalive must be a boolean, "client", or null to unset')
    }
    patch.cacheKeepalive = cacheKeepalive ?? undefined
  }
  if (supervisor !== undefined) {
    if (supervisor !== null && !isDefault(supervisor)) {
      const { min, max } = CACHE_KEEPALIVE_BEAT_LIMITS
      return refuse(400, `supervisor must be { enabled: boolean, maxBeats: a whole number from ${min} to ${max} }, or null to unset`)
    }
    patch.cacheKeepaliveSupervisor = supervisor === null ? undefined : { enabled: supervisor.enabled, maxBeats: supervisor.maxBeats }
  }
  if (Object.keys(patch).length > 0) {
    saveSettings(patch)
    const now = cacheKeepaliveInForce()
    log(`[PROXY] Cache keepalive updated: ${now.mode} (${now.source}), at most ${now.maxBeats} beats per idle period (${now.maxBeatsSource})`)
  }
  return Response.json(state(), { headers })
}
