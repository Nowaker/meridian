import { envIntValue } from "../env"

export function oauthUsageCacheTtlMs(): number {
  return Math.min(5 * 60_000, Math.max(30_000, envIntValue("USAGE_CACHE_TTL_MS") ?? 0))
}
