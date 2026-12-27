/** How long the ChatGPT seats can carry the work: `proxy/chatgpt/outlook.ts`. */
import { describe, expect, it } from "bun:test"
import { ChatGptOutlook, chatGptUnits, seatUnitsPerPoint, type SeatReading } from "../proxy/chatgpt/outlook"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const T0 = Date.UTC(2026, 11, 27)
const M = 1_000_000

const seat = (id: string, planWeight: number, used: number, at: number, limits?: SeatReading["limits"]): SeatReading => ({
  id, planWeight, limits, reading: { fetchedAt: at, windows: [{ type: "seven_day", utilization: used, resetsAt: T0 + 5 * DAY }] },
})
const turn = (account: string, millions: number, at: number, sessionId?: string) => ({
  account, sessionId, at, model: "gpt-6.2-sol", tokens: { input: millions * M, output: 0, cacheRead: 0, cacheWrite: 0 },
})

describe("what a turn costs", () => {
  it("counts in uncached GPT-6.2 Sol tokens, a cached one at a twentieth", () => {
    const tokens = { input: 1_000, output: 100, cacheRead: 20_000, cacheWrite: 0 }
    expect(chatGptUnits("gpt-6.2-sol", tokens, T0)).toBeCloseTo(1_000 + 500 + 1_000, 5)
    expect(chatGptUnits("gpt-6-luna", tokens, T0)).toBeCloseTo((1_000 + 500 + 2_000) / 20, 5)
    expect(chatGptUnits("a-model-nobody-priced", tokens, T0)).toBeCloseTo(2_500, 5)
  })

  it("knows the measured plan sizes and draws a line between them", () => {
    expect([1, 5, 20, null].map(weight => seatUnitsPerPoint("seven_day", weight) / M)).toEqual([0.23, 2.5, 4.8, 2.5])
    expect(seatUnitsPerPoint("seven_day", 10) / M).toBeCloseTo(3.27, 1)
    expect(seatUnitsPerPoint("five_hour", 1)).toBe(50_000)
  })
})

describe("hours left", () => {
  it("is unknown until the seats have been watched for an hour", () => {
    const outlook = new ChatGptOutlook()
    outlook.watch([seat("a", 5, 0.5, T0)])
    outlook.served(turn("a", 10, T0))
    expect(outlook.outlook([seat("a", 5, 0.5, T0)], T0 + 59 * 60_000)).toEqual({ hoursLeft: null, atLeast: false, unknownBecause: "not_measured_yet", unmeasured: [] })
  })

  it("adds up the open seats at the pace of all work, what others use included", () => {
    const outlook = new ChatGptOutlook()
    outlook.watch([seat("a", 5, 0.5, T0), seat("b", 20, 0.9, T0)])
    // Eight points of a 5x week in an hour are 20M; half of it came through here.
    const now = T0 + HOUR
    outlook.served(turn("a", 10, now - 60_000))
    const open = [seat("a", 5, 0.58, now), seat("b", 20, 0.9, now)]
    outlook.watch(open)
    // 5M an hour from here, averaged over two hours, and 10M from elsewhere, against 105M and 48M left.
    expect(outlook.outlook(open, now).hoursLeft).toBeCloseTo(153 / 15, 0)
    // A reserve ends it earlier; a seat that is closed is not counted.
    expect(outlook.outlook([seat("a", 5, 0.58, now, { seven_day: 0.6 })], now).hoursLeft).toBeCloseTo(5 / 15, 1)
    expect(outlook.outlook([], now).hoursLeft).toBe(0)
    expect(outlook.outlook([...open, seat("c", 5, 0, now)], now).unmeasured).toEqual(["c"])
  })

  it("counts recorded turns after a restart, under a seat's present name", () => {
    const outlook = new ChatGptOutlook()
    outlook.restore([{
      timestamp: T0, adapter: "chatgpt", profileId: "old", sessionKey: undefined, clientSessionId: "s", keepalive: false, model: "gpt-6.2-sol",
      inputTokens: 1_000, outputTokens: 10, cacheReadInputTokens: 80_000, cacheCreationInputTokens: 0,
    }], id => id === "old" ? "a" : id)
    expect(outlook.session("s")).toEqual({ account: "a", at: T0, warmUntil: T0 + HOUR / 2, contextTokens: 81_000 })
    expect(outlook.session("other")).toBeUndefined()
  })
})
