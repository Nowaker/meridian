import { oauthUsageCacheTtlMs } from "./usageCacheConfig"

export const CAPACITY_OBSERVATION_MAX_AGE_MS = 120_000

/**
 * How old a Claude usage reading may be and still prove its account closed. A
 * refusal needs that proof for every account at once, so the oldest reading
 * decides: it is nearly the cache's time old when the supervisor sees it, and
 * the supervisor's evidence is up to a minute older before the next arrives.
 */
export function claudeReadingMaxAgeMs(): number {
  return Math.max(CAPACITY_OBSERVATION_MAX_AGE_MS, oauthUsageCacheTtlMs() + 60_000)
}

/**
 * A CVP holder the supervisor keeps out of general work by policy: it covers
 * the account for an attestation without proving any capacity spent.
 */
export const POLICY_PRESERVED_REASON = "cybersec-preserved"

/**
 * Header saying whether an unpinned plain Claude request keeps off the
 * accounts managed-excluded as `POLICY_PRESERVED_REASON`; without it the
 * instance's `cybersecPreservationDefault` decides.
 */
export const CYBERSEC_PRESERVATION_HEADER = "x-meridian-cybersec-preservation"

export type CybersecPreservationResolution =
  | { readonly value: "on" | "off"; readonly source: "header" | "default"; readonly error: null }
  | { readonly value: null; readonly source: null; readonly error: string }

/** The header's `on`/`off` (case-insensitive), else the default; any other value is an error to refuse. */
export function resolveCybersecPreservation(header: string | undefined, defaultOn: boolean): CybersecPreservationResolution {
  if (header === undefined) return { value: defaultOn ? "on" : "off", source: "default", error: null }
  const value = header.trim().toLowerCase()
  if (value === "on" || value === "off") return { value, source: "header", error: null }
  return { value: null, source: null, error: `${CYBERSEC_PRESERVATION_HEADER}: expected on or off` }
}

const PROTECTION_REASONS = new Set([
  "spent", "usage-reserve", "weekly-reserve", "extra-usage",
  "loaner-gate", "unmeasured-loaner", "unmeasured-loaner-cap",
  POLICY_PRESERVED_REASON,
])

export interface ManagedExclusionEvidence {
  readonly observedAt: number
  readonly profiles: ReadonlySet<string>
  readonly reasons: ReadonlyMap<string, string>
}

export function parseManagedExclusionEvidence(value: unknown, allowed: ReadonlySet<string>,
  reasonTypes: ReadonlySet<string> = PROTECTION_REASONS): ManagedExclusionEvidence | undefined {
  if (typeof value !== "object" || value === null || !("version" in value) || value.version !== 1 ||
    !("observedAt" in value) || typeof value.observedAt !== "number" || !Number.isSafeInteger(value.observedAt) ||
    value.observedAt <= 0 || !("reasons" in value) || !value.reasons || typeof value.reasons !== "object" ||
    Array.isArray(value.reasons)) return undefined

  const reasons = new Map<string, string>()
  for (const [id, reason] of Object.entries(value.reasons)) {
    if (!allowed.has(id) || typeof reason !== "string" || !reasonTypes.has(reason)) return undefined
    reasons.set(id, reason)
  }
  return { observedAt: value.observedAt, profiles: new Set(reasons.keys()), reasons }
}

export function capacityObservationIsFresh(at: number, now: number, maxAgeMs = CAPACITY_OBSERVATION_MAX_AGE_MS): boolean {
  return Number.isFinite(at) && at <= now && now - at <= maxAgeMs
}
