import type { OAuthUsageSnapshot, OAuthUsageWindow } from "./oauthUsage"
import { claudeModelFamily } from "./models"
import { claudeFamilyAllowanceBuckets } from "./freshPlanExhaustion"
import type { RateLimitEntry } from "./rateLimitStore"
import { newestClaudeWindows } from "./usageReserve"
import type { LoanerTier } from "./loanerTiers"

const MAX_USAGE_AGE_MS = 30_000
const ANSWERED_USAGE_MAX_AGE_MS = 5 * 60_000

interface RouteQuery {
  readonly provider: string
  readonly model: string
  readonly variant: string
  readonly loaner_tier?: LoanerTier
}

type Usage = {
  readonly fetchedAt: number | null
  readonly stale?: boolean
  readonly error?: unknown
  readonly failure?: unknown
  readonly windows: readonly OAuthUsageWindow[]
  readonly validUntil?: number
}

export function routeAvailability(route: RouteQuery, eligible: readonly Usage[], now: number) {
  let allotment = 0
  let observedAt: number | null = null
  let validUntil: number | null = null
  for (const usage of eligible) {
    const at = usage.fetchedAt
    if (usage.stale || usage.error || usage.failure || at === null || !Number.isFinite(at) || now < at || now - at > MAX_USAGE_AGE_MS) continue
    if (usage.windows.length === 0) continue
    let expires = Math.min(usage.validUntil ?? 0, at + MAX_USAGE_AGE_MS)
    let remaining = 1
    for (const { utilization, resetsAt } of usage.windows) {
      if (utilization === null || !Number.isFinite(utilization) || utilization < 0 || utilization >= 1 ||
        resetsAt === null || !Number.isFinite(resetsAt) || resetsAt <= now) {
        remaining = 0
        break
      }
      remaining = Math.min(remaining, 1 - utilization)
      expires = Math.min(expires, resetsAt)
    }
    if (remaining > allotment && (!route.loaner_tier || Number.isSafeInteger(expires) && expires > now)) {
      observedAt = at
      allotment = remaining
      validUntil = expires
    }
  }
  return { ...route, version: 1, available: allotment > 0, routable_allotment: allotment, observed_at: observedAt,
    ...(route.loaner_tier ? { valid_until: validUntil } : {}) }
}

const CLAUDE_WIRE_ID = /^claude-(?:opus|fable|mythos|sonnet|haiku)-\d+(?:-\d+)*$/

export function isExactClaudeWireModel(model: string): boolean {
  return model === CLAUDE_WIRE_ID.exec(model)?.[0]
}

export function claudeReturnUsage(model: string, snapshot: OAuthUsageSnapshot, sdk: readonly RateLimitEntry[]): Usage | undefined {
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

/**
 * One account's return evidence, observed at the newer of two times: a clean
 * usage reading at most 30 seconds old, or the account's last answered turn
 * at most 30 seconds old on top of a reading at most five minutes old. The
 * second keeps a busy account whose usage reads are being rate-limited. A
 * refusal since the reading rules out both.
 */
export function claudeReturnEvidence(model: string, input: {
  readonly now: number
  /** The last good reading taken with the current credential. */
  readonly reading: OAuthUsageSnapshot | undefined
  /** Whether a later read of it failed. */
  readonly readingFailed: boolean
  readonly answeredAt: number | undefined
  readonly refusedAt: number | undefined
  readonly sdk: readonly RateLimitEntry[]
}): Usage | undefined {
  const { now, reading, answeredAt, refusedAt } = input
  if (!reading || (refusedAt !== undefined && refusedAt >= reading.fetchedAt)) return undefined
  const usage = claudeReturnUsage(model, reading, input.sdk)
  if (!usage) return undefined
  const recent = (at: number, maxAge: number) => Number.isFinite(at) && at <= now && now - at <= maxAge
  const observed: number[] = []
  if (!input.readingFailed && recent(reading.fetchedAt, MAX_USAGE_AGE_MS)) observed.push(reading.fetchedAt)
  if (answeredAt !== undefined && recent(answeredAt, MAX_USAGE_AGE_MS) && recent(reading.fetchedAt, ANSWERED_USAGE_MAX_AGE_MS)) observed.push(answeredAt)
  return observed.length > 0 ? { ...usage, fetchedAt: Math.max(...observed) } : undefined
}
