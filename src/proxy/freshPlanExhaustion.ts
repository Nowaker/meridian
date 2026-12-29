import type { OAuthUsageSnapshot } from "./oauthUsage"
import type { ClaudeModelFamily } from "./models"
import type { RateLimitEntry } from "./rateLimitStore"
import type { ClaudeExtraUsagePolicy } from "./routing"
import { capacityObservationIsFresh } from "./managedExclusionEvidence"

const ACCOUNT_WINDOWS = ["five_hour", "seven_day"] as const
const FABLE_ALLOWANCE = ["seven_day_fable", "seven_day_overage_included"] as const

type PlanObservations = {
  readonly now: number
  readonly oauth?: OAuthUsageSnapshot
  readonly sdk: readonly RateLimitEntry[]
}

export function claudeFamilyAllowanceBuckets(family: ClaudeModelFamily): readonly string[] {
  return family === "fable" ? FABLE_ALLOWANCE : [`seven_day_${family}`]
}

export function freshFamilyPlanExhaustion(family: ClaudeModelFamily, input: PlanObservations): number | null {
  return freshExhaustion(claudeFamilyAllowanceBuckets(family), input)
}

export function freshPlanExhaustion(input: PlanObservations & { readonly policy: ClaudeExtraUsagePolicy }): number | null {
  const { now, policy, oauth, sdk } = input
  if (policy !== "never" && (!oauth || oauth.stale || !capacityObservationIsFresh(oauth.fetchedAt, now) || oauth.extraUsage?.isEnabled !== false ||
    sdk.some(event => event.observedAt >= oauth.fetchedAt && event.isUsingOverage === true))) return null
  return freshExhaustion(ACCOUNT_WINDOWS, input)
}

function freshExhaustion(buckets: readonly string[], { now, oauth, sdk }: PlanObservations): number | null {
  const resetTimes = buckets.flatMap(type => {
    const observed = sdk.find(event => event.rateLimitType === type)
    const sampled = oauth?.windows.find(window => window.type === type)
    const window = observed && (!sampled || !oauth || observed.observedAt > oauth.fetchedAt)
      ? { at: observed.observedAt, utilization: observed.utilization, resetsAt: observed.resetsAt }
      : sampled && oauth && !oauth.stale
        ? { at: oauth.fetchedAt, utilization: sampled.utilization, resetsAt: sampled.resetsAt }
        : undefined
    // At least 1: the provider reports a window gone slightly over as it is (1.02).
    return window && capacityObservationIsFresh(window.at, now) && typeof window.utilization === "number" && window.utilization >= 1 && typeof window.resetsAt === "number" &&
      Number.isFinite(window.resetsAt) && window.resetsAt > now ? [window.resetsAt] : []
  })
  return resetTimes.length === 0 ? null : Math.max(...resetTimes)
}
