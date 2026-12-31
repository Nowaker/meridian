/** How long the ChatGPT seats can carry the work: `proxy/chatgpt/outlook.ts`. */
import { describe, expect, it } from "bun:test"
import { ChatGptOutlook, chatGptUnits, measuredSeatWeight, seatUnitsPerPoint, type SeatReading } from "../proxy/chatgpt/outlook"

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
    expect([1, 5, 20, null].map(measuredSeatWeight)).toEqual([expect.closeTo(0.46, 5), 5, expect.closeTo(9.6, 5), null])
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

describe("which seat a session works on", () => {
  const MIN = 60_000
  const HISTORY = 200_000
  /** Seats of one pool, their use following what the sessions placed on them really took. */
  function pool(seats: readonly SeatReading[]) {
    const outlook = new ChatGptOutlook()
    const spent = new Map(seats.map(({ id }) => [id, 0]))
    const now = (at: number) => seats.map(s => ({
      ...s, reading: { fetchedAt: at, windows: s.reading.windows.map(w => ({ ...w, utilization: w.utilization! + spent.get(s.id)! / (100 * seatUnitsPerPoint("seven_day", s.planWeight)) })) },
    }))
    const place = (sessionId: string | undefined, at: number, open = seats.map(({ id }) => id)) => {
      outlook.watch(now(at))
      return outlook.place({ sessionId, model: "gpt-6.2-sol", size: HISTORY * 3.5, now: at, open, read: () => now(at) })!
    }
    const work = (sessionId: string, at: number, millions: number, open?: string[]) => {
      const { account } = place(sessionId, at, open)
      outlook.served({ account, sessionId, at, model: "gpt-6.2-sol", tokens: { input: HISTORY, output: (millions * M - HISTORY) / 5, cacheRead: 0, cacheWrite: 0 } })
      spent.set(account, spent.get(account)! + millions * M)
      return account
    }
    const used = (at: number) => Object.fromEntries(now(at).map(s => [s.id, s.reading.windows[0]!.utilization! / (s.limits?.seven_day ?? 1)]))
    return { outlook, place, work, used }
  }

  it("stays while its cache is warm, and may move once it is not", () => {
    const { work, place } = pool([seat("a", 5, 0, T0), seat("b", 5, 0.02, T0)])
    expect(work("s", T0, 1)).toBe("a")
    for (let i = 0; i < 6; i++) work("other" + i, T0 + MIN, 20, ["a"])
    expect(place("s", T0 + 30 * MIN)).toMatchObject({ account: "a", moment: "resident" })
    expect(place("s", T0 + 31 * MIN)).toMatchObject({ account: "b", from: "a", moment: "cold", choice: "by_room" })
  })

  it("leaves a seat that closes at once, for the one with the most room", () => {
    const { work, place } = pool([seat("a", 5, 0.1, T0), seat("b", 5, 0.8, T0), seat("c", 5, 0.4, T0)])
    expect(work("s", T0, 1)).toBe("a")
    expect(place("s", T0 + MIN, ["b", "c"])).toMatchObject({ account: "c", moment: "closed" })
  })

  /** Ten hours at the pace of a busy day: a session begins every 400 seconds and works two hours, 540M units in all. */
  const busyDay = (work: ReturnType<typeof pool>["work"]) => {
    const steps = Array.from({ length: 90 }, (_, i) => Array.from({ length: 12 }, (_, step) => ({ session: "s" + i, at: T0 + i * 400_000 + step * 10 * MIN }))).flat()
    for (const { session, at } of steps.sort((a, b) => a.at - b.at)) work(session, at, 0.5)
    return steps.at(-1)!.at
  }

  it("runs a Pro, three corporate seats and a small one down together, a Pro counted at its measured size", () => {
    const { work, used } = pool([seat("pro", 20, 0, T0), ...["corp1", "corp2", "corp3"].map(id => seat(id, 5, 0, T0)), seat("small", 1, 0, T0)])
    const end = used(busyDay(work))
    // What the large ones have left is even, within a few sessions of 6M and what each keeps free.
    const left = [480 * (1 - end.pro!), ...["corp1", "corp2", "corp3"].map(id => 250 * (1 - end[id]!))]
    expect(Math.max(...left) - Math.min(...left)).toBeLessThan(60)
    expect(end.small).toBeLessThan(1)
  })

  it("counts a reserved seat only up to its reserve", () => {
    const { work, used } = pool([seat("pro", 20, 0, T0, { seven_day: 0.25 }), ...["corp1", "corp2", "corp3"].map(id => seat(id, 5, 0, T0))])
    const end = used(busyDay(work))
    // It has only 120M to give, so the others come first and it never passes them.
    expect(end.pro).toBeLessThan(1)
    expect(Math.min(end.corp1!, end.corp2!, end.corp3!)).toBeGreaterThan(0.5)
  })

  it("uses a week that renews soon before one that has days left", () => {
    const soon: SeatReading = { ...seat("soon", 5, 0.6, T0), reading: { fetchedAt: T0, windows: [{ type: "seven_day", utilization: 0.6, resetsAt: T0 + 20 * HOUR }] } }
    expect(pool([seat("later", 5, 0, T0), soon]).place("s", T0).account).toBe("soon")
  })

  it("takes a borrowed seat only when no own one has room, and first what would be lost", () => {
    const borrowed: SeatReading = { ...seat("loaner", 20, 0, T0, { seven_day: 0.3 }), borrowed: true }
    expect(pool([borrowed, seat("own", 5, 0.8, T0)]).place("s", T0).account).toBe("own")
    expect(pool([borrowed, seat("own", 5, 0.99, T0)]).place("s", T0).account).toBe("loaner")
    expect(pool([{ ...borrowed, borrowed: false, useUpFirst: true }, seat("own", 5, 0, T0)]).place("s", T0).account).toBe("loaner")
  })

  it("prefers a seat with a recent reading, and spreads requests that name no session", () => {
    const old = { ...seat("old", 20, 0, T0 - HOUR) }
    const outlook = new ChatGptOutlook()
    const seats = [old, seat("fresh", 5, 0.5, T0)]
    outlook.watch(seats)
    expect(outlook.place({ sessionId: undefined, model: "gpt-6.2-sol", size: 1_000, now: T0, open: ["old", "fresh"], read: () => seats })?.account).toBe("fresh")
    expect(outlook.place({ sessionId: undefined, model: "gpt-6.2-sol", size: 1_000, now: T0, open: [], read: () => seats })).toBeUndefined()
  })
})
