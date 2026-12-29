import type { CodexUsageEntry } from "../codex/types"
import type { CodexPoolResult } from "../codex/pool"
import { createHash } from "node:crypto"
import { NO_ROUTABLE_ACCOUNT_CODE, earliestOpening, noRoutableSummary, poolRecovery, type NoRoutableProfile } from "../profileHealth"
import { capacityObservationIsFresh, type ManagedExclusionEvidence } from "../managedExclusionEvidence"
import { recoveryFor } from "../refusal"
import { parseRetryAfterMs, retryAfterHeaders, retryAfterSeconds } from "../retryAfter"
import { decidedByNote, type RefusalOrigin } from "../refusalOrigin"
import type { UsageReserveState } from "../usageReserve"
import type { CodexAccountUsage } from "../codex/usage"
import type { ChatGptCreditsPolicy } from "./features"

export const CHATGPT_MANAGED_PROTECTION_REASONS: ReadonlySet<string> = new Set([
  "spent", "usage-reserve", "weekly-reserve", "loaner-gate",
])

/**
 * What a refused turn is proven to have met: no capacity, with when the
 * soonest seat opens, or the supervisor keeping every seat out, which says
 * nothing about capacity.
 */
export type ChatGptRouteRefusalProof =
  | { readonly reason: "quota_exhausted" | "reserve_held"; readonly resetAt: number | null }
  | { readonly reason: "managed_pool_blocked" }

export function chatGptRefusalPoolKey(result: CodexPoolResult | undefined): string | undefined {
  if (!result?.pool || result.error) return
  return createHash("sha256").update(JSON.stringify(result.pool.accounts)).digest("hex")
}

export function chatGptRefusalBinding(headers: Headers, body: Record<string, unknown>) {
  const requestId = headers.get("x-request-id")
  const { model, reasoning } = body
  if (headers.get("x-meridian-route-refusal") !== "1" || headers.has("x-meridian-profile") ||
      headers.has("x-meridian-require") || headers.has("x-meridian-internal-hop") ||
      !requestId || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(requestId) ||
      typeof model !== "string" || !model || typeof reasoning !== "object" || reasoning === null ||
      !("effort" in reasoning) || typeof reasoning.effort !== "string" || !reasoning.effort) return
  return { requestId, model, variant: reasoning.effort }
}

/** When a spent seat serves again: once the last of its spent windows renews. */
function chatGptPlanExhaustedUntil(entry: Pick<CodexUsageEntry, "windows">, now: number): number | null {
  const resets = entry.windows.flatMap(window => window.utilization === 1 && window.resetsAt !== null &&
    window.resetsAt > now && (window.limitWindowSeconds ?? 0) > 0 ? [window.resetsAt] : [])
  return resets.length > 0 ? Math.max(...resets) : null
}

export interface ChatGptRefusalInput {
  readonly binding: NonNullable<ReturnType<typeof chatGptRefusalBinding>>
  /** The credentials of the seats the turn could reach; absent when they could not prove capacity. */
  readonly poolKey?: string
  readonly excluded: ReadonlySet<string>
  readonly listed: ReadonlySet<string>
  readonly reserveHeld: ReadonlyMap<string, UsageReserveState>
  readonly uncertainty: ReadonlySet<string>
  readonly newerSeatEvidence: (seat: string, observedAt: number) => boolean
}

/**
 * Why no seat of the pool had capacity for the turn. Each seat is proven by
 * itself. No ordinary request reaches one the supervisor keeps out, so the
 * fresh typed reason it stated is enough; every other seat needs its own fresh
 * reading. A pool whose seats are out for different reasons is `reserve_held`
 * when any of them only keeps capacity back: the route could open before every
 * plan resets.
 */
export function proveChatGptRouteRefusal(input: ChatGptRefusalInput, fleet: {
  readonly seats: readonly string[]
  readonly entries: readonly Pick<CodexUsageEntry, "id" | "plan" | "windows" | "fetchedAt" | "stale" | "error" | "failure">[]
  readonly usageEvidence: ReadonlyMap<string, CodexAccountUsage>
  readonly managed?: ManagedExclusionEvidence
  readonly now: number
  readonly profile: (seat: string) => string | undefined
  readonly blocked: (seat: string) => boolean
  readonly currentReserve: (seat: string) => UsageReserveState | null
  readonly creditsPolicy: (seat: string) => ChatGptCreditsPolicy
  /** Whether the catalog is known to list the exact route for any plan at all. */
  readonly routeListed: boolean
  readonly routeOffered: (plan: string) => boolean
}): ChatGptRouteRefusalProof | undefined {
  const { now, seats } = fleet
  if (seats.length === 0 || input.uncertainty.size > 0) return
  const managed = fleet.managed && capacityObservationIsFresh(fleet.managed.observedAt, now) ? fleet.managed : undefined
  const entries = new Map(fleet.entries.map(entry => [entry.id, entry]))
  const freshReading = (seat: string) => {
    const entry = entries.get(seat)
    const evidence = fleet.usageEvidence.get(seat)
    if (!entry?.plan || entry.fetchedAt === null || entry.stale || entry.error !== null || entry.failure !== null ||
        evidence?.identityConfirmed !== true || evidence.planType === null || evidence.fetchedAt !== entry.fetchedAt ||
        !capacityObservationIsFresh(entry.fetchedAt, now) || fleet.blocked(seat) ||
        input.newerSeatEvidence(seat, entry.fetchedAt)) return
    return { entry, evidence, offered: fleet.routeOffered(entry.plan.slug) }
  }
  let reason: "quota_exhausted" | "reserve_held" | undefined
  const resets: number[] = []
  const prove = (proven: "quota_exhausted" | "reserve_held", opensAt: number | null) => {
    if (reason !== "reserve_held") reason = proven
    if (opensAt !== null) resets.push(opensAt)
  }
  for (const seat of seats) {
    const reading = freshReading(seat)
    if (input.excluded.has(seat)) {
      const stated = managed?.reasons.get(fleet.profile(seat) ?? "")
      if (!stated) return
      // Only a seat out because it is spent comes back with its plan.
      if (stated === "spent") prove("quota_exhausted", reading?.offered ? chatGptPlanExhaustedUntil(reading.entry, now) : null)
      else prove("reserve_held", null)
      continue
    }
    if (!input.listed.has(seat) || !reading || !fleet.routeListed) return
    // A seat whose plan does not offer this route could not serve it on any
    // quota.
    if (!reading.offered) continue

    const { entry, evidence } = reading
    const reset = chatGptPlanExhaustedUntil(entry, now)
    if (input.reserveHeld.has(seat)) {
      const reserve = fleet.currentReserve(seat)
      if (!reserve || reset !== null || entry.windows.length === 0 || entry.windows.some(window => window.utilization === null ||
          (window.limitWindowSeconds ?? 0) <= 0 || window.resetsAt === null || window.resetsAt <= now)) return
      prove("reserve_held", reserve.opensAt !== null && reserve.opensAt > now ? reserve.opensAt : null)
      continue
    }
    if (fleet.creditsPolicy(seat) !== "never" && !evidence.creditsProvenEmpty) return
    if (reset === null) return
    prove("quota_exhausted", reset)
  }
  return reason ? { reason, resetAt: resets.length > 0 ? Math.min(...resets) : null } : undefined
}

export const NO_ROUTABLE_CHATGPT_PREFIX = "No routable ChatGPT account: "

/**
 * The answer to a pool turn no ChatGPT seat can take: the same
 * `no_routable_account` error a Claude pool gives, which a client parks on
 * and resumes once a seat frees. With `attested`, the pre-dispatch proof for
 * the exact request is added (`route_refusal` and its marker header), which
 * is what lets a client move the turn to another provider instead. A proof
 * without a reset leaves the rest of the answer as it is unattested.
 */
export function chatGptNoRoutableResponse(input: {
  readonly requestId: string
  readonly profiles: readonly NoRoutableProfile[]
  readonly now: number
  /** Said after the per-seat summary, such as which usage reserve holds a seat back. */
  readonly detail?: string
  readonly decidedBy: RefusalOrigin
  /** The provider's own wait, kept over Meridian's estimate when a seat stated one. */
  readonly retryAfter?: string | null
  readonly attested?: {
    readonly binding: NonNullable<ReturnType<typeof chatGptRefusalBinding>>
    readonly proof: ChatGptRouteRefusalProof
  }
}): Response {
  const { attested, profiles } = input
  const capacity = attested && "resetAt" in attested.proof ? attested.proof : undefined
  const resetAtMs = capacity ? capacity.resetAt : earliestOpening(profiles)
  const pool = capacity ? recoveryFor("no_capacity", capacity.resetAt) : poolRecovery(profiles)
  const statedWaitMs = parseRetryAfterMs(input.retryAfter, input.now)
  const recovery = pool.retry_at === null && statedWaitMs !== null ? recoveryFor(pool.reason, input.now + statedWaitMs) : pool
  return Response.json({ error: {
    type: "rate_limit_error", code: NO_ROUTABLE_ACCOUNT_CODE, request_id: attested?.binding.requestId ?? input.requestId,
    message: `${NO_ROUTABLE_CHATGPT_PREFIX}${noRoutableSummary("no seat can take this request", profiles)}${input.detail ? ` ${input.detail}` : ""} ${decidedByNote(input.decidedBy)}`,
    decided_by: input.decidedBy,
    recovery,
    reset_at: resetAtMs === null ? null : new Date(resetAtMs).toISOString(),
    profiles: profiles.map(p => ({ id: p.id, reason: p.reason, resets_at: p.resetsAt === null ? null : new Date(p.resetsAt).toISOString() })),
    ...(attested ? { route_refusal: { version: 1, phase: "before_inference", sent: false, provider: "chatgpt",
      model: attested.binding.model, variant: attested.binding.variant, reason: attested.proof.reason } } : {}),
  } }, { status: 429, headers: {
    "cache-control": "no-store", ...(attested ? { "x-meridian-route-refusal": "1" } : {}),
    ...(input.retryAfter ? { "retry-after": input.retryAfter } : retryAfterHeaders(retryAfterSeconds({ status: 429, resetAtMs, now: input.now }))),
  } })
}
