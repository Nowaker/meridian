import type { OAuthUsageSnapshot } from "./oauthUsage"
import type { RateLimitEntry } from "./rateLimitStore"
import type { ClaudeExtraUsagePolicy } from "./routing"
import { capacityObservationIsFresh } from "./managedExclusionEvidence"

const ACCOUNT_WINDOWS = ["five_hour", "seven_day"] as const

/** Claude Code's own wording for a spent plan window, as it says it on a 429. */
const NAMED_LIMIT: Record<(typeof ACCOUNT_WINDOWS)[number], RegExp> = {
  five_hour: /\b(?:hit|reached) your (?:5-hour|session) limit\b/i,
  seven_day: /\b(?:hit|reached) your weekly limit\b/i,
}

/** The refusal Meridian recorded for this account, for the credential the account holds now. */
export interface PlanRefusal {
  /** The refusal's own error text. */
  readonly message: string
  /** The `rejected` rate-limit event that refusal produced. */
  readonly sdkRejection: RateLimitEntry
}

/**
 * Claude Code marks any 429 `rejected`, also a throttle while the window is
 * open, and states no utilization. A rejected event therefore counts as a
 * spent window only when it is the one the account's own refusal produced,
 * with the credential it holds now, that refusal names that window's limit,
 * and neither a newer allowed event for a plan window nor a newer answered
 * turn shows the account serving again.
 */
function rejectionIsSpent(type: (typeof ACCOUNT_WINDOWS)[number], observed: RateLimitEntry, sdk: readonly RateLimitEntry[], refusal: PlanRefusal | undefined, answeredAt: number | undefined): boolean {
  if (!refusal || refusal.sdkRejection !== observed || !NAMED_LIMIT[type].test(refusal.message)) return false
  if (answeredAt !== undefined && answeredAt > observed.observedAt) return false
  return !sdk.some(event => (ACCOUNT_WINDOWS as readonly string[]).includes(event.rateLimitType ?? "") &&
    event.observedAt > observed.observedAt && event.status !== "rejected")
}

export function freshPlanExhaustion(input: {
  readonly now: number
  readonly policy: ClaudeExtraUsagePolicy
  readonly oauth?: OAuthUsageSnapshot
  readonly sdk: readonly RateLimitEntry[]
  readonly refusal?: PlanRefusal
  /** When the account last answered a turn. */
  readonly answeredAt?: number
}): number | null {
  const { now, policy, oauth, sdk, refusal, answeredAt } = input
  const fresh = (at: number) => capacityObservationIsFresh(at, now)
  if (policy !== "never" && (!oauth || oauth.stale || !fresh(oauth.fetchedAt) || oauth.extraUsage?.isEnabled !== false ||
    sdk.some(event => event.observedAt >= oauth.fetchedAt && event.isUsingOverage === true))) return null
  const resetTimes = ACCOUNT_WINDOWS.flatMap(type => {
    const observed = sdk.find(event => event.rateLimitType === type)
    const sampled = oauth?.windows.find(window => window.type === type)
    const window = observed && (!sampled || !oauth || observed.observedAt > oauth.fetchedAt)
      ? { at: observed.observedAt,
          utilization: observed.status === "rejected" && rejectionIsSpent(type, observed, sdk, refusal, answeredAt) ? 1 : observed.utilization,
          resetsAt: observed.resetsAt }
      : sampled && oauth && !oauth.stale
        ? { at: oauth.fetchedAt, utilization: sampled.utilization, resetsAt: sampled.resetsAt }
        : undefined
    return window && fresh(window.at) && window.utilization === 1 && typeof window.resetsAt === "number" &&
      Number.isFinite(window.resetsAt) && window.resetsAt > now ? [window.resetsAt] : []
  })
  return resetTimes.length === 0 ? null : Math.max(...resetTimes)
}
