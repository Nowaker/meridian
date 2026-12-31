/** Balanced, round-robin or automatic, the pure rule: `proxy/routingStrategy.ts`. */
import { describe, expect, it } from "bun:test"
import { SessionAdmission } from "../proxy/sessionAdmission"
import { AutomaticStrategy, chatGptStrategy, chosenStrategy, describeStrategy, parseRoutingStrategies, type MoveFigures } from "../proxy/routingStrategy"

const MIN = 60_000
const HOUR = 60 * MIN
const T0 = Date.UTC(2026, 11, 27, 12)
const cost = (share: number): MoveFigures => ({ sessions: 31, units: share * 80_000_000, account: "small", window: "five_hour", windowUnits: 80_000_000 })

describe("automatic", () => {
  it("spreads out at once, and comes together only after an hour of low cost", () => {
    const strategy = new AutomaticStrategy("round-robin")
    expect(strategy.decide(cost(0.05), T0)).toMatchObject({ inUse: "round-robin", why: "between", since: T0 })
    expect(strategy.decide(cost(0.051), T0 + MIN)).toMatchObject({ inUse: "balanced", why: "above", since: T0 + MIN })
    expect(strategy.decide(cost(0.024), T0 + 2 * MIN)).toMatchObject({ inUse: "balanced", why: "below" })
    expect(strategy.decide(cost(0.024), T0 + 61 * MIN).inUse).toBe("balanced")
    expect(strategy.decide(cost(0.024), T0 + 62 * MIN)).toMatchObject({ inUse: "round-robin", since: T0 + 62 * MIN })
    expect(strategy.decide(cost(0.04), T0 + 63 * MIN).inUse).toBe("round-robin")
  })

  it("starts the hour again after every rise, and changes nothing without figures", () => {
    const strategy = new AutomaticStrategy("balanced")
    strategy.decide(cost(0.01), T0)
    strategy.decide(cost(0.03), T0 + 50 * MIN)
    expect(strategy.decide(cost(0.01), T0 + 70 * MIN).inUse).toBe("balanced")
    expect(strategy.decide(null, T0 + 120 * MIN)).toMatchObject({ inUse: "balanced", why: "unknown", share: null })
    expect(strategy.decide(cost(0.01), T0 + 150 * MIN).inUse).toBe("balanced")
    expect(strategy.decide(cost(0.01), T0 + 210 * MIN).inUse).toBe("round-robin")
  })
})

describe("the figures", () => {
  it("count the sessions with a warm cache against the smallest window that runs out first", () => {
    const admission = new SessionAdmission()
    const step = (key: string, tokens: number, at: number, modelWeight = 1) => admission.observeStep({
      key, account: "a", at, modelWeight, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: tokens },
    })
    step("cold", 900_000, T0 - 2 * HOUR)
    step("s", 400_000, T0 - 30 * MIN)
    step("light", 100_000, T0 - MIN, 0.5)
    const moving = admission.movingAll(T0)
    expect(moving.sessions).toBe(2)
    expect(moving.units).toBeCloseTo(1.9 * 450_000, 3)
    for (const id of ["small", "large"]) admission.observeReading({ account: id, window: "seven_day", utilization: 0.1, resetsAt: T0 + 90 * HOUR, at: T0 })
    admission.observeReading({ account: "small", window: "five_hour", utilization: 0.9, resetsAt: T0 + HOUR, at: T0 })
    const large = { id: "large", planWeight: 20 }
    expect(admission.smallest([large, { id: "small", planWeight: 6.25, limits: { five_hour: 0.9 } }], T0)).toEqual({ account: "small", window: "five_hour", windowUnits: 72_000_000 })
    expect(admission.smallest([large], T0)).toEqual({ account: "large", window: "seven_day", windowUnits: 1_700_000_000 })
    expect(admission.smallest([], T0)).toBeUndefined()
  })
})

describe("what a person reads", () => {
  it("names the choice, the cost and the limit", () => {
    const strategy = new AutomaticStrategy("balanced")
    expect(describeStrategy(strategy.decide(cost(0.84), T0))).toBe("Balanced, chosen automatically: moving the 31 running sessions once would use 84% of small's five hours; the limit is 5%.")
    expect(describeStrategy(strategy.decide(null, T0))).toBe("Balanced, until it is known what moving the running sessions would cost.")
    expect(describeStrategy(chosenStrategy("round-robin", { ...cost(0.012), sessions: 1 }))).toBe("Round-robin, as set: moving the one running session once would use 1.2% of small's five hours.")
  })
})

describe("routingStrategy", () => {
  it("places ChatGPT sessions by room unless round-robin is saved", () => {
    expect([undefined, "automatic", "balanced", "round-robin"].map(saved => {
      const { setting, inUse, why } = chatGptStrategy(saved as Parameters<typeof chatGptStrategy>[0])
      return [setting, inUse, why]
    })).toEqual([["automatic", "balanced", "by_room"], ["automatic", "balanced", "by_room"], ["automatic", "balanced", "by_room"], ["round-robin", "round-robin", "set"]])
    expect(describeStrategy(chatGptStrategy("round-robin"))).toBe("Round-robin, as set.")
  })

  it("takes known providers and strategies only", () => {
    expect(parseRoutingStrategies({ claude: "balanced", chatgpt: "automatic" })).toEqual({ claude: "balanced", chatgpt: "automatic" })
    expect(parseRoutingStrategies({})).toEqual({})
    for (const bad of [{ claude: "sticky" }, { chatgpt: "balanced" }, { gemini: "balanced" }, { claude: null }, [], "balanced", 1]) expect(parseRoutingStrategies(bad)).toBeUndefined()
  })
})
