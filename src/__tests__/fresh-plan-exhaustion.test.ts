/**
 * Whether an account's plan is spent, from fresh readings (freshPlanExhaustion),
 * when the newest reading is Claude Code's own refusal event.
 */
import { describe, expect, it } from "bun:test"
import { freshPlanExhaustion } from "../proxy/freshPlanExhaustion"
import { _RateLimitStoreForTests } from "../proxy/rateLimitStore"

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

const recorded = (info: Parameters<_RateLimitStoreForTests["record"]>[1], at = NOW - 1_000) => {
  const store = new _RateLimitStoreForTests()
  store.record("p", info, at)
  return store.getAll("p")
}

describe("freshPlanExhaustion over a refusal event", () => {
  it.each(["five_hour", "seven_day"] as const)("counts a %s refusal that states no utilization as spent", (window) => {
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk: recorded(refusal(window)) })).toBe(RESET_S * 1000)
  })

  it("lets the refusal override an older reading that was not yet at 100%", () => {
    const oauth = { fetchedAt: NOW - 60_000, extraUsage: null, bankedResets: null,
      windows: [{ type: "five_hour", utilization: 0.97, resetsAt: RESET_S * 1000 }] }
    expect(freshPlanExhaustion({ now: NOW, policy: "never", oauth, sdk: recorded(refusal("five_hour")) })).toBe(RESET_S * 1000)
  })

  it("does not count an allowed event, a stale refusal or a refusal whose reset passed", () => {
    expect(freshPlanExhaustion({ now: NOW, policy: "never",
      sdk: recorded({ status: "allowed", rateLimitType: "five_hour", resetsAt: RESET_S, isUsingOverage: false }) })).toBeNull()
    expect(freshPlanExhaustion({ now: NOW, policy: "never", sdk: recorded(refusal("five_hour"), NOW - 10 * 60_000) })).toBeNull()
    expect(freshPlanExhaustion({ now: NOW, policy: "never",
      sdk: recorded({ ...refusal("five_hour"), resetsAt: Math.floor((NOW - 1_000) / 1000) }) })).toBeNull()
  })
})
