/**
 * Whether an account's plan is spent, from fresh readings (freshPlanExhaustion),
 * when the newest reading is Claude Code's own refusal event.
 */
import { describe, expect, it } from "bun:test"
import { freshPlanExhaustion, type PlanRefusal } from "../proxy/freshPlanExhaustion"
import { _RateLimitStoreForTests, type RateLimitEntry } from "../proxy/rateLimitStore"

const NOW = 1_800_000_000_000
const RESET_S = Math.floor((NOW + 3_600_000) / 1000)

/**
 * The rate_limit_info Claude Code 2.1.354 emits for a 429 (bundled CLI: the
 * 429 handler sets status "rejected" on what it reads from the
 * anthropic-ratelimit-unified-* headers): the representative claim as the
 * window, its reset in epoch seconds, and no utilization.
 */
const refusal = (rateLimitType: "five_hour" | "seven_day") => ({
  status: "rejected" as const,
  resetsAt: RESET_S,
  rateLimitType,
  overageStatus: "rejected" as const,
  overageDisabledReason: "org_level_disabled" as const,
  isUsingOverage: false,
})

/** Claude Code's error text for each window's limit, as mini's telemetry recorded it. */
const SAID = {
  five_hour: "Claude Code returned an error result: You've hit your 5-hour limit · resets 2am (America/Chicago)",
  seven_day: "Claude Code returned an error result: You've hit your weekly limit · resets Dec 22 at 11pm (America/Chicago)",
}
const THROTTLE = "Claude Code returned an error result: API Error: 429 rate limit exceeded"

type Info = Parameters<_RateLimitStoreForTests["record"]>[1]

/** The account's events, oldest first, as the store keeps them. */
function events(...recorded: Array<[Info, number]>): RateLimitEntry[] {
  const store = new _RateLimitStoreForTests()
  for (const [info, at] of recorded) store.record("p", info, at)
  return store.getAll("p")
}

/** A refusal whose rejected event is the one stored for `window`. */
function refused(sdk: readonly RateLimitEntry[], window: "five_hour" | "seven_day", message = SAID[window]): PlanRefusal {
  return { message, sdkRejection: sdk.find(event => event.rateLimitType === window)! }
}

const at = NOW - 1_000

describe("freshPlanExhaustion over a refusal event", () => {
  it.each(["five_hour", "seven_day"] as const)("counts a %s refusal whose text names that limit as spent", (window) => {
    const sdk = events([refusal(window), at])
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk, refusal: refused(sdk, window) })).toBe(RESET_S * 1000)
  })

  it("lets a named refusal override an older reading that was not yet at 100%", () => {
    const oauth = { fetchedAt: NOW - 60_000, extraUsage: null, bankedResets: null,
      windows: [{ type: "five_hour", utilization: 0.97, resetsAt: RESET_S * 1000 }] }
    const sdk = events([refusal("five_hour"), at])
    expect(freshPlanExhaustion({ now: NOW, policy: "never", oauth, sdk, refusal: refused(sdk, "five_hour") })).toBe(RESET_S * 1000)
  })

  it("does not count a throttle 429 that names no limit, or a refusal of the other window", () => {
    const sdk = events([refusal("five_hour"), at])
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk })).toBeNull()
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk, refusal: refused(sdk, "five_hour", THROTTLE) })).toBeNull()
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk, refusal: refused(sdk, "five_hour", SAID.seven_day) })).toBeNull()
  })

  it("does not count a rejected event the account's refusal did not produce", () => {
    // Another credential's refusal, or one a later event replaced.
    const sdk = events([refusal("five_hour"), at])
    const elsewhere = events([refusal("five_hour"), at])
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk, refusal: refused(elsewhere, "five_hour") })).toBeNull()
  })

  it("stops counting once the account answers a turn or reports a plan window allowed again", () => {
    const sdk = events([refusal("five_hour"), at])
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk, refusal: refused(sdk, "five_hour"), answeredAt: at + 500 })).toBeNull()
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk, refusal: refused(sdk, "five_hour"), answeredAt: at - 500 })).toBe(RESET_S * 1000)
    const reopened = events([refusal("five_hour"), at - 500],
      [{ status: "allowed", rateLimitType: "seven_day", resetsAt: RESET_S, isUsingOverage: false }, at])
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk: reopened, refusal: refused(reopened, "five_hour") })).toBeNull()
  })

  it("keeps the reserve policy's Extra Usage rule as it was", () => {
    const sdk = events([refusal("five_hour"), at])
    const named = refused(sdk, "five_hour")
    const reading = (isEnabled: boolean | null) => ({ fetchedAt: NOW - 60_000, bankedResets: null, windows: [],
      extraUsage: isEnabled === null ? null : { isEnabled } }) as unknown as Parameters<typeof freshPlanExhaustion>[0]["oauth"]
    expect(freshPlanExhaustion({ now: NOW, policy: "reserve", sdk, refusal: named })).toBeNull()
    expect(freshPlanExhaustion({ now: NOW, policy: "reserve", oauth: reading(null), sdk, refusal: named })).toBeNull()
    expect(freshPlanExhaustion({ now: NOW, policy: "reserve", oauth: reading(true), sdk, refusal: named })).toBeNull()
    expect(freshPlanExhaustion({ now: NOW, policy: "reserve", oauth: reading(false), sdk, refusal: named })).toBe(RESET_S * 1000)
  })

  it("does not count an allowed event, a stale refusal or a refusal whose reset passed", () => {
    const allowed = events([{ status: "allowed", rateLimitType: "five_hour", resetsAt: RESET_S, isUsingOverage: false }, at])
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk: allowed })).toBeNull()
    const stale = events([refusal("five_hour"), NOW - 10 * 60_000])
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk: stale, refusal: refused(stale, "five_hour") })).toBeNull()
    const past = events([{ ...refusal("five_hour"), resetsAt: Math.floor((NOW - 1_000) / 1000) }, at])
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk: past, refusal: refused(past, "five_hour") })).toBeNull()
  })
})
