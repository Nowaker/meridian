import { describe, expect, it } from "bun:test"
import { planSeatReset } from "../proxy/chatgpt/resetPolicy"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEEK = 7 * DAY
const NOW = Date.UTC(2026, 10, 28, 12)
const DEADLINE = NOW + 46 * HOUR

function plan(utilization: number, elapsedMinutes: number, expiresAt = NOW + 48 * HOUR) {
  return planSeatReset({
    seat: "seat-1",
    windows: [{ type: "7d", utilization, resetsAt: NOW + WEEK - elapsedMinutes * MINUTE, limitWindowSeconds: WEEK / 1000 }],
    credits: [{ id: "c-1", status: "available", expiresAt }],
    applicable: 0, attempts: [], decisions: {}, now: NOW,
    settings: { enabled: true, nearEmptyPoints: 0.5, safetyMarginHours: 2, askAheadHours: 6, renewalWaitHours: 24 },
  })
}

describe("reset usage projections", () => {
  it("keeps the deadline at 1% used three minutes into the weekly window", () => {
    expect(plan(0.01, 3, NOW + 3 * HOUR)).toMatchObject({ trigger: "deadline", due: false, earliestRedeemAt: NOW + HOUR })
  })

  it("does not project even a high burn rate before the minimum sample age", () => {
    expect(plan(0.5, 29)).toMatchObject({ trigger: "deadline", due: false, earliestRedeemAt: DEADLINE })
  })

  it("still gives advance notice of a fast burn after a half-hour sample", () => {
    expect(plan(0.5, 30)).toMatchObject({ trigger: "usage", due: false, earliestRedeemAt: NOW + 29 * MINUTE + 42_000 })
  })

  it.each([0.995, 1])("is due at %p used even with a three-minute sample", utilization => {
    expect(plan(utilization, 3)).toMatchObject({ trigger: "usage", due: true, earliestRedeemAt: NOW })
  })

  it("is due at the deadline even with an immature sample", () => {
    expect(plan(0.01, 3, NOW + 2 * HOUR)).toMatchObject({ trigger: "deadline", due: true, earliestRedeemAt: NOW })
  })

  it("does not project a window that renews before the reset's deadline before the minimum sample age", () => {
    expect(plan(0.5, 29, NOW + 10 * DAY)).toMatchObject({ trigger: "deadline", due: false, earliestRedeemAt: NOW + 10 * DAY - 2 * HOUR })
  })

  it("projects a window that renews before the reset's deadline, but days after it runs out, after a half-hour sample", () => {
    expect(plan(0.5, 30, NOW + 10 * DAY)).toMatchObject({ trigger: "usage", due: false, earliestRedeemAt: NOW + 29 * MINUTE + 42_000 })
  })
})
