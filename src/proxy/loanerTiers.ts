import { CAPACITY_OBSERVATION_MAX_AGE_MS } from "./managedExclusionEvidence"
import { errorEnvelope, recoveryFor } from "./refusal"

export const LOANER_TIER_PREFIX = "/loaner-tiers/v1"
export const LOANER_TIER_HEADER = "x-meridian-loaner-tier"
export const LOANER_TIER_REFUSAL_HEADER = "x-meridian-loaner-tier-refusal"
export const LOANER_TIER_CAPABILITY = "loaner-routing-tiers-v1"
/** Advertised while this instance takes tiers relayed from the Meridian whose logins it serves on. */
export const RELAYED_LOANER_TIER_CAPABILITY = "loaner-routing-tiers-relayed-v1"
/** How long a relayed observation may serve: about the life of the access tokens relayed with it. */
export const RELAYED_TIER_MAX_AGE_MS = 8 * 60 * 60_000

export type LoanerTier = "prioritized" | "unrestricted"
export type LoanerProvider = "anthropic" | "openai"
type Pool = {
  readonly observedAt: number; readonly validUntil: number; readonly profiles: readonly string[]
  readonly relievedBaselineLoanerIds?: readonly string[]; readonly relievedBaselineReserveIds?: readonly string[]
} &
  Readonly<Record<LoanerTier, readonly string[]>>
type Pools = Partial<Record<LoanerProvider, Pool>>
export type LoanerRoster = readonly { readonly id: string; readonly aliases?: readonly string[] }[]

const providers = ["anthropic", "openai"] as const
const generationPaths = new Set(["/v1/messages", "/messages", "/v1/responses", "/v1/chat/completions", "/v1/images/generations", "/v1/images/edits"])

export function loanerCanonicalPath(method: string, pathname: string): string | undefined {
  if (!pathname.startsWith(LOANER_TIER_PREFIX + "/")) return
  const path = pathname.slice(LOANER_TIER_PREFIX.length)
  if (method === "POST" && generationPaths.has(path) || method === "GET" && path === "/v1/models") return path
}

export function parseLoanerTier(value: string | undefined): LoanerTier | undefined {
  return value === "prioritized" || value === "unrestricted" ? value : undefined
}

export function loanerTierFor(request: Request): LoanerTier | undefined {
  const tier = request.headers.get(LOANER_TIER_HEADER)
  return tier && loanerCanonicalPath(request.method, new URL(request.url).pathname) ? parseLoanerTier(tier) : undefined
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function uniqueIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id => typeof id === "string" && id.length > 0) && new Set(value).size === value.length
}

function matchesRoster(pool: Pool, roster: LoanerRoster): boolean {
  const names = new Set<string>()
  for (const member of roster) {
    for (const name of new Set([member.id, ...member.aliases ?? []])) {
      if (names.has(name)) return false
      names.add(name)
    }
  }
  return roster.length === pool.profiles.length && roster.every(member => pool.profiles.includes(member.id))
}

function parsePool(value: unknown, roster: LoanerRoster, now: number, maxAgeMs: number): Pool | undefined {
  if (!record(value) || Object.keys(value).some(key => !["observedAt", "validUntil", "profiles", "prioritized", "unrestricted", "relievedBaselineLoanerIds", "relievedBaselineReserveIds"].includes(key))) return
  const { observedAt, validUntil, profiles, prioritized, unrestricted, relievedBaselineLoanerIds, relievedBaselineReserveIds } = value
  if (typeof observedAt !== "number" || !Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt > now ||
      typeof validUntil !== "number" || !Number.isSafeInteger(validUntil) || validUntil <= now ||
      validUntil - observedAt > maxAgeMs ||
      !uniqueIds(profiles) || !uniqueIds(prioritized) || !uniqueIds(unrestricted)) return
  if (relievedBaselineLoanerIds !== undefined && (!uniqueIds(relievedBaselineLoanerIds) ||
      relievedBaselineLoanerIds.some(id => !prioritized.includes(id) && !unrestricted.includes(id)))) return
  if (relievedBaselineReserveIds !== undefined && (!uniqueIds(relievedBaselineReserveIds) ||
      relievedBaselineReserveIds.some(id => !unrestricted.includes(id) || prioritized.includes(id) || relievedBaselineLoanerIds?.includes(id)))) return
  const pool = { observedAt, validUntil, profiles, prioritized, unrestricted,
    relievedBaselineLoanerIds, relievedBaselineReserveIds }
  if (!matchesRoster(pool, roster) || [...prioritized, ...unrestricted].some(id => !profiles.includes(id))) return
  return pool
}

function isOrderedSubset(subset: readonly string[], whole: readonly string[]): boolean {
  let index = 0
  for (const id of whole) if (subset[index] === id) index++
  return index === subset.length
}

/**
 * `relayed` is whether this instance serves on another Meridian's logins. Its
 * supervisor then relays that Meridian's tiers, which must outlive the link to
 * it: they hold up to `RELAYED_TIER_MAX_AGE_MS`, and the same observation may
 * be written again with another relief, since only the exclusions here age.
 */
export function createLoanerTierSettings(roster: (provider: LoanerProvider) => LoanerRoster, relayed: () => boolean = () => false) {
  let pools: Pools = {}
  const highWater: Partial<Record<LoanerProvider, number>> = {}
  const current = (provider: LoanerProvider, now: number) => {
    const pool = pools[provider]
    if (!pool) return
    if (pool.observedAt <= now && now < pool.validUntil && matchesRoster(pool, roster(provider))) return pool
    delete pools[provider]
  }
  return {
    active(now: number) {
      return { version: 1, pools: Object.fromEntries(providers.flatMap(provider => {
        const pool = current(provider, now)
        return pool ? [[provider, pool]] : []
      })) }
    },
    projection(provider: LoanerProvider, tier: LoanerTier, now: number) {
      const pool = current(provider, now)
      return pool && { order: pool[tier], validUntil: pool.validUntil }
    },
    relief(provider: LoanerProvider, tier: LoanerTier, now: number) {
      const pool = current(provider, now)
      return { loaners: pool?.relievedBaselineLoanerIds ?? [], reserves: tier === "unrestricted" ? pool?.relievedBaselineReserveIds ?? [] : [] }
    },
    prepare(value: unknown, now: number, managed: readonly string[]): { readonly error: 400 | 409 } | { readonly commit: () => void } {
      if (!record(value) || value.version !== 1 || Object.keys(value).length !== 2 || !record(value.pools) ||
          Object.keys(value.pools).some(key => key !== "anthropic" && key !== "openai")) return { error: 400 }
      const next: Pools = {}
      const isRelayed = relayed()
      for (const provider of providers) {
        if (!(provider in value.pools)) continue
        const pool = parsePool(value.pools[provider], roster(provider), now, isRelayed ? RELAYED_TIER_MAX_AGE_MS : CAPACITY_OBSERVATION_MAX_AGE_MS)
        if (!pool || [...pool.relievedBaselineLoanerIds ?? [], ...pool.relievedBaselineReserveIds ?? []].some(id => !managed.includes(id))) return { error: 400 }
        const previous = current(provider, now)
        const seen = highWater[provider] ?? 0
        if (pool.observedAt < seen || (!isRelayed && pool.observedAt === seen && (!previous || pool.validUntil > previous.validUntil ||
            !isOrderedSubset(pool.prioritized, previous.prioritized) || !isOrderedSubset(pool.unrestricted, previous.unrestricted) ||
            !(pool.relievedBaselineLoanerIds ?? []).every(id => previous.relievedBaselineLoanerIds?.includes(id)) ||
            !(pool.relievedBaselineReserveIds ?? []).every(id => previous.relievedBaselineReserveIds?.includes(id))))) return { error: 409 }
        next[provider] = pool
      }
      return { commit: () => {
        pools = next
        for (const provider of providers) {
          const pool = next[provider]
          if (pool) highWater[provider] = pool.observedAt
        }
      } }
    },
    clear() { pools = {} },
  }
}

export function keepsManagedExclusion(input: {
  readonly provider: LoanerProvider; readonly id: string; readonly reason?: string
  readonly relief: { readonly loaners: readonly string[]; readonly reserves: readonly string[] }
}): boolean {
  const { reason } = input
  if (input.relief.reserves.includes(input.id)) return reason !== undefined && reason !== "usage-reserve" && reason !== "weekly-reserve"
  if (input.relief.loaners.includes(input.id)) return reason !== undefined && reason !== "loaner-gate" &&
    !(input.provider === "anthropic" && (reason === "unmeasured-loaner" || reason === "unmeasured-loaner-cap"))
  return true
}

export class LoanerTierUnavailable extends Error {
  constructor() { super("No currently eligible profile in the requested loaner tier") }
}

export const LOANER_TIER_UNAVAILABLE_CODE = "loaner_tier_unavailable"
export type LoanerTierRefusalReason = "tier_empty"

/** `recovery`: `invalid_request` for a request that names a tier and an account at once, which no tier will ever take. */
export function loanerTierResponse(openai: boolean, reason?: LoanerTierRefusalReason, recovery: "loaner_tier" | "invalid_request" = "loaner_tier"): Response {
  const error = { type: "overloaded_error", code: LOANER_TIER_UNAVAILABLE_CODE, message: new LoanerTierUnavailable().message, reason, recovery: recoveryFor(recovery) }
  return Response.json(openai ? { error } : errorEnvelope("anthropic", error), {
    status: 503, headers: reason ? { [LOANER_TIER_REFUSAL_HEADER]: reason } : undefined,
  })
}

export function stripLoanerTierRefusalHeader(response: Response): Response {
  if (!response.headers.has(LOANER_TIER_REFUSAL_HEADER)) return response
  const headers = new Headers(response.headers)
  headers.delete(LOANER_TIER_REFUSAL_HEADER)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}
