import type { OAuthUsageSnapshot, OAuthUsageWindow } from "./oauthUsage"
import { claudeModelFamily } from "./models"
import { claudeFamilyAllowanceBuckets } from "./freshPlanExhaustion"
import type { RateLimitEntry } from "./rateLimitStore"
import { newestClaudeWindows } from "./usageReserve"
import type { LoanerTier } from "./loanerTiers"
import type { CodexUsageReading } from "./codex/service"
import type { CodexUsageWindow } from "./codex/types"
import { oauthUsageCacheTtlMs } from "./usageCacheConfig"

/** How old an answer's observation may be for a client to act on it: OpenCode and Vibeterm refuse an older one. */
const MAX_USAGE_AGE_MS = 30_000
const ANSWERED_USAGE_MAX_AGE_MS = 5 * 60_000

interface RouteQuery {
  readonly provider: string
  readonly model: string
  readonly variant: string
  readonly loaner_tier?: LoanerTier
}

/**
 * Why no account is available, the reasons nearest to a yes last. An answer
 * gives the nearest one of its accounts, and never says whose it is.
 */
const UNAVAILABLE_REASONS = [
  "unsupported_request", "pool_routing_off", "tier_not_published", "no_account",
  "account_excluded", "login_unusable", "account_held_back", "model_not_offered", "no_room",
  "refused_since_reading", "usage_unconfirmed", "usage_unread", "usage_read_failed", "usage_stale", "models_unread",
] as const
export type RouteUnavailableReason = typeof UNAVAILABLE_REASONS[number]

export type RouteUsage = {
  readonly fetchedAt: number | null
  readonly stale?: boolean
  readonly error?: unknown
  readonly failure?: unknown
  readonly windows: readonly OAuthUsageWindow[]
  readonly proofMaxAgeMs?: number
  readonly validUntil?: number
}

/**
 * Each candidate account's usage evidence, or why it has none. The answer
 * names an account observed in the last 30 seconds before any other, and the
 * one with the most room among those: a reading may prove room for minutes,
 * but a client would refuse the answer for its age.
 */
export function routeAvailability(route: RouteQuery, candidates: readonly (RouteUsage | RouteUnavailableReason)[], now: number) {
  let nearest = candidates.length === 0 ? UNAVAILABLE_REASONS.indexOf("no_account") : -1
  const rule = (reason: RouteUnavailableReason) => { nearest = Math.max(nearest, UNAVAILABLE_REASONS.indexOf(reason)) }
  let allotment = 0
  let observedAt: number | null = null
  let validUntil: number | null = null
  let recent = false
  for (const usage of candidates) {
    if (typeof usage === "string") { rule(usage); continue }
    const at = usage.fetchedAt
    const maxAge = usage.proofMaxAgeMs ?? MAX_USAGE_AGE_MS
    if (usage.stale || usage.error || usage.failure || at === null || !Number.isFinite(at) || now < at || now - at > maxAge) { rule("usage_stale"); continue }
    if (usage.windows.length === 0) { rule("usage_unconfirmed"); continue }
    let expires = Math.min(usage.validUntil ?? 0, at + MAX_USAGE_AGE_MS)
    let remaining = 1
    for (const { utilization, resetsAt } of usage.windows) {
      if (utilization === null || !Number.isFinite(utilization) || utilization < 0 || utilization >= 1 ||
        resetsAt === null || !Number.isFinite(resetsAt) || resetsAt <= now) {
        remaining = 0
        rule(utilization !== null && utilization >= 1 ? "no_room" : "usage_unconfirmed")
        break
      }
      remaining = Math.min(remaining, 1 - utilization)
      expires = Math.min(expires, resetsAt)
    }
    if (remaining === 0) continue
    if (route.loaner_tier && !(Number.isSafeInteger(expires) && expires > now)) { rule("usage_stale"); continue }
    const isRecent = now - at <= MAX_USAGE_AGE_MS
    if (observedAt === null || (isRecent !== recent ? isRecent : remaining > allotment || (remaining === allotment && at > observedAt))) {
      recent = isRecent
      observedAt = at
      allotment = remaining
      validUntil = expires
    }
  }
  return { ...route, version: 1, available: allotment > 0, routable_allotment: allotment, observed_at: observedAt,
    ...(route.loaner_tier ? { valid_until: validUntil } : {}),
    ...(allotment > 0 ? {} : { reason: UNAVAILABLE_REASONS[nearest] ?? "usage_stale" }) }
}

/**
 * When an account was last known to have room: a clean reading within its
 * provider's age limit, or its last answered turn at most 30 seconds old on top of a
 * reading at most five minutes old, whichever is newer. The second keeps a
 * busy account whose usage is read rarely, or whose reads are being
 * rate-limited. A refusal since the reading rules out both.
 */
function roomObservedAt(input: {
  readonly now: number
  readonly readAt: number
  readonly readingFailed: boolean
  readonly answeredAt: number | undefined
  readonly refusedAt: number | undefined
  readonly readingMaxAgeMs?: number
}): { fetchedAt: number; proofMaxAgeMs: number } | RouteUnavailableReason {
  const { now, readAt, readingFailed, answeredAt, refusedAt } = input
  if (refusedAt !== undefined && refusedAt >= readAt) return "refused_since_reading"
  const recent = (at: number, maxAge: number) => Number.isFinite(at) && at <= now && now - at <= maxAge
  const readingMaxAgeMs = input.readingMaxAgeMs ?? MAX_USAGE_AGE_MS
  const read = !readingFailed && recent(readAt, readingMaxAgeMs)
  if (answeredAt !== undefined && (!read || answeredAt > readAt) && recent(answeredAt, MAX_USAGE_AGE_MS) && recent(readAt, ANSWERED_USAGE_MAX_AGE_MS)) {
    return { fetchedAt: answeredAt, proofMaxAgeMs: MAX_USAGE_AGE_MS }
  }
  return read ? { fetchedAt: readAt, proofMaxAgeMs: readingMaxAgeMs } : readingFailed ? "usage_read_failed" : "usage_stale"
}

/** One ChatGPT seat's evidence, by the rule of `roomObservedAt`. */
export function chatGptRouteEvidence(input: {
  readonly now: number
  /** What reading the seat with its current credential gave; undefined when never read. */
  readonly reading: CodexUsageReading | undefined
  /** The windows the seat's latest response stated. */
  readonly stated: { readonly windows: readonly CodexUsageWindow[]; readonly at: number } | undefined
  /** When the seat last answered a turn on its plan. */
  readonly answeredAt: number | undefined
  readonly refusedAt: number | undefined
}): RouteUsage | RouteUnavailableReason {
  const { now, reading, stated, answeredAt, refusedAt } = input
  if (!reading) return "usage_unread"
  const { usage, failed: readingFailed } = reading
  if (!usage) return "usage_read_failed"
  if (usage.identityConfirmed !== true) return "usage_unconfirmed"
  const proof = roomObservedAt({ now, readAt: usage.fetchedAt, readingFailed, answeredAt, refusedAt })
  if (typeof proof === "string") return proof
  const newer = (stated && stated.at > usage.fetchedAt ? stated.windows : []).filter(({ utilization, resetsAt }) => utilization !== null && resetsAt !== null)
  const windows = usage.windows.map(window => newer.find(({ limitWindowSeconds }) => limitWindowSeconds === window.limitWindowSeconds) ?? window)
  return { fetchedAt: proof.fetchedAt, windows }
}

const CLAUDE_WIRE_ID = /^claude-(?:opus|fable|mythos|sonnet|haiku)-\d+(?:-\d+)*$/

export function isExactClaudeWireModel(model: string): boolean {
  return model === CLAUDE_WIRE_ID.exec(model)?.[0]
}

export function claudeReturnUsage(model: string, snapshot: OAuthUsageSnapshot, sdk: readonly RateLimitEntry[]): RouteUsage | undefined {
  const family = claudeModelFamily(model)
  const modelSlug = model.slice("claude-".length).replaceAll("-", "_")
  const exactScope = `seven_day_${modelSlug}`
  const tierScope = `seven_day_${modelSlug.replace(/^mythos_/, "fable_")}`
  const allowance = claudeFamilyAllowanceBuckets(family)
  const scoped = new Set([...allowance, exactScope, tierScope])
  if (family === "fable") {
    if (modelSlug.startsWith("mythos_")) scoped.add("seven_day_mythos")
  }
  const governing = (type: string) => type === "five_hour" || type === "seven_day" || scoped.has(type)
  // An account without a five-hour limit (20x plans) reports no such window;
  // one Anthropic sent but Meridian could not read is listed as unreadable.
  if (snapshot.stale || snapshot.unreadableWindowTypes?.some(governing) ||
    !snapshot.windows.some(window => window.type === "seven_day")) return undefined
  if (family === "fable" && !snapshot.windows.some(({ type }) => type === tierScope || allowance.includes(type))) return undefined
  // Claude Code reports an ordinary admitted request as `allowed` with no
  // utilization; only a refusal, a warning it cannot size, or a request paid
  // from Extra Usage says less room.
  if (sdk.some(event => event.observedAt >= snapshot.fetchedAt &&
    (!event.rateLimitType || governing(event.rateLimitType)) &&
    (event.status === "rejected" || event.isUsingOverage === true ||
      (event.status !== "allowed" && event.utilization === undefined)))) return undefined
  const windows = newestClaudeWindows(snapshot, sdk).filter(window => governing(window.type))
  return { fetchedAt: snapshot.fetchedAt, windows }
}

/** One Claude account's return evidence, by the rule of `roomObservedAt`. */
export function claudeReturnEvidence(model: string, input: {
  readonly now: number
  /** The last good reading taken with the current credential. */
  readonly reading: OAuthUsageSnapshot | undefined
  /** Whether a later read of it failed. */
  readonly readingFailed: boolean
  readonly answeredAt: number | undefined
  readonly refusedAt: number | undefined
  readonly sdk: readonly RateLimitEntry[]
}): RouteUsage | RouteUnavailableReason {
  const { now, reading, readingFailed, answeredAt, refusedAt } = input
  if (!reading) return readingFailed ? "usage_read_failed" : "usage_unread"
  const usage = claudeReturnUsage(model, reading, input.sdk)
  if (!usage) return "usage_unconfirmed"
  const proof = roomObservedAt({ now, readAt: reading.fetchedAt, readingFailed, answeredAt, refusedAt,
    readingMaxAgeMs: oauthUsageCacheTtlMs() + MAX_USAGE_AGE_MS })
  return typeof proof === "string" ? proof : { ...usage, ...proof }
}
