import { parseLimitWording } from "./limitDetection"
import type { OAuthUsageSnapshot } from "./oauthUsage"
import type { SpentRecord } from "./profileHealth"
import type { RateLimitEntry } from "./rateLimitStore"

export const NO_ROUTABLE_CLAUDE_PROFILE = { status: "unavailable", reason: "no_routable_profile" } as const

export interface ClaudeRefusalEvidence {
  readonly attemptStartedAt: number
  readonly credential: { readonly kind: "own" | "injected"; readonly id: string }
  readonly sdkRejection?: RateLimitEntry
}

export function claudeAccountIsSpent(input: {
  readonly now: number
  readonly sdk: readonly RateLimitEntry[]
  readonly oauth: OAuthUsageSnapshot | undefined
  readonly refusal?: { readonly spent: SpentRecord; readonly evidence: ClaudeRefusalEvidence }
}): boolean {
  const { now, sdk, oauth, refusal } = input
  if (!refusal) return false

  const { spent, evidence } = refusal
  const { bucket, resetsAt, source, reported } = spent.diagnosis
  if (!reported || (bucket !== "five_hour" && bucket !== "seven_day") ||
    resetsAt === null || !Number.isFinite(resetsAt) || resetsAt <= now) return false

  const window = sdk.find(event => event.rateLimitType === bucket)
  const wording = parseLimitWording(spent.message)
  if (wording.bucket !== null && wording.bucket !== bucket) return false
  const currentSdkRefusal = source === "sdk_event" && window?.status === "rejected" &&
    window === evidence.sdkRejection && window.resetsAt === resetsAt
  const explicitReset = source === "error_message" && !wording.tierBanner && wording.clock !== null
  if (!currentSdkRefusal && !explicitReset) return false

  const weekOrSessionOpen = (window?.observedAt ?? 0) > spent.at && window?.status !== "rejected"
  const nextSample = oauth && !oauth.stale && oauth.fetchedAt > spent.at ? oauth : undefined
  const sampledWindow = nextSample?.windows.find(entry => entry.type === bucket)
  if (weekOrSessionOpen || (sampledWindow && (sampledWindow.utilization ?? 1) < 1)) return false
  return oauth?.extraUsage?.isEnabled !== true && !sdk.some(event =>
    event.observedAt >= evidence.attemptStartedAt && (event.isUsingOverage === true ||
      ((event.overageStatus === "allowed" || event.overageStatus === "allowed_warning") &&
        (event.overageResetsAt === undefined || event.overageResetsAt > now))),
  )
}
