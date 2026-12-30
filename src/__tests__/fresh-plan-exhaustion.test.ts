import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { freshPlanExhaustion } from "../proxy/freshPlanExhaustion"
import type { OAuthUsageSnapshot } from "../proxy/oauthUsage"

const NOW = 1_800_000_000_000
const RESET = NOW + 3_600_000
const KEY = "MERIDIAN_USAGE_CACHE_TTL_MS"
const POLICIES: ["never" | "reserve"][] = [["never"], ["reserve"]]
let previous: string | undefined

beforeEach(() => { previous = process.env[KEY]; delete process.env[KEY] })
afterEach(() => {
  if (previous === undefined) delete process.env[KEY]
  else process.env[KEY] = previous
})

const reading = (age: number, isEnabled: boolean | null = false, utilization = 1): OAuthUsageSnapshot => ({
  fetchedAt: NOW - age, bankedResets: null, windows: [{ type: "five_hour", utilization, resetsAt: RESET }],
  extraUsage: isEnabled === null ? null : { isEnabled, monthlyLimit: 0, usedCredits: 0, utilization: null, currency: "USD", exponent: 2 },
})
const refusal = (age: number) => ({ status: "rejected" as const, rateLimitType: "five_hour" as const, utilization: 1, resetsAt: RESET, observedAt: NOW - age })

describe("how long a used-up window is proof", () => {
  it.each(POLICIES)("counts a reading for two minutes, or the usage cache's time and one more (%s)", (policy) => {
    const proof = (age: number) => freshPlanExhaustion({ now: NOW, policy, oauth: reading(age), sdk: [] })
    expect([proof(120_000), proof(120_001)]).toEqual([RESET, null])

    process.env[KEY] = "180000"
    expect([proof(240_000), proof(240_001)]).toEqual([RESET, null])
  })

  it("counts a limit event for two minutes, whatever the usage cache", () => {
    process.env[KEY] = "180000"
    const proof = (age: number) => freshPlanExhaustion({ now: NOW, policy: "never", sdk: [refusal(age)] })
    expect([proof(120_000), proof(120_001)]).toEqual([RESET, null])
  })

  it.each(POLICIES)("takes no proof from a reading with Extra Usage on or unread, however new (%s)", (policy) => {
    for (const isEnabled of [true, null]) expect(freshPlanExhaustion({ now: NOW, policy, oauth: reading(0, isEnabled), sdk: [] })).toBeNull()
  })

  it("does not fall back to an older limit event past such a reading", () => {
    expect(freshPlanExhaustion({ now: NOW, policy: "never", oauth: reading(1_000, true, 0.4), sdk: [refusal(5_000)] })).toBeNull()
  })
})
