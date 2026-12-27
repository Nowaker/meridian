/** Staying for a renewal, the pure rule: `proxy/renewalWait.ts`. */
import { describe, expect, it } from "bun:test"
import { parseRenewalWaitMinutes, RenewalWaits, type ClosedHome, type RestingPlace } from "../proxy/renewalWait"

const MIN = 60_000
const T0 = Date.UTC(2026, 11, 27, 12)
const home = (extra: Partial<RestingPlace> = {}): RestingPlace => ({ account: "a", contextTokens: 200_000, warmUntil: T0 + 60 * MIN, ...extra })
const closed = (minutes: number | null, extra: Partial<ClosedHome> = {}): ClosedHome => ({ renewsAt: minutes === null ? null : T0 + minutes * MIN, closedBeyond: false, ...extra })

describe("a session waits for its account's renewal", () => {
  it("only where the renewal is near, nothing else keeps the account closed, and the cache survives", () => {
    const waits = (place: RestingPlace, why: ClosedHome, minutes = 10) => new RenewalWaits().decide("s", place, why, minutes, T0) !== undefined
    expect(waits(home(), closed(10))).toBe(true)
    expect(waits(home(), closed(11))).toBe(false)
    expect(waits(home(), closed(11), 20)).toBe(true)
    expect(waits(home(), closed(10), 0)).toBe(false)
    expect(waits(home(), closed(null))).toBe(false)
    expect(waits(home(), closed(-1))).toBe(false)
    expect(waits(home(), closed(5, { closedBeyond: true }))).toBe(false)
    expect(waits(home({ contextTokens: 49_999 }), closed(5))).toBe(false)
    expect(waits(home({ warmUntil: T0 + 10 * MIN }), closed(5))).toBe(true)
    expect(waits(home({ warmUntil: T0 + 10 * MIN - 1 }), closed(5))).toBe(false)
  })

  it("comes back at one moment shortly after it, each session at its own", () => {
    const waits = new RenewalWaits()
    const first = waits.decide("s", home(), closed(8), 10, T0)!
    expect(first).toMatchObject({ account: "a", renewsAt: T0 + 8 * MIN, since: T0, started: true })
    expect(waits.decide("s", home(), closed(8), 10, T0 + 5 * MIN)).toEqual({ ...first, started: false })
    const returns = Array.from({ length: 50 }, (_, i) => waits.decide(`session-${i}`, home(), closed(8), 10, T0)!.retryAt - (T0 + 8 * MIN))
    expect(Math.min(...returns)).toBeGreaterThanOrEqual(10_000)
    expect(Math.max(...returns)).toBeLessThan(30_000)
    expect(new Set(returns).size).toBeGreaterThan(40)
  })

  it("never longer than allowed in all, however often the renewal moves", () => {
    const waits = new RenewalWaits()
    expect(waits.decide("s", home(), closed(8), 10, T0)).toBeDefined()
    expect(waits.decide("s", home(), closed(12), 10, T0 + 6 * MIN)).toBeUndefined()
  })

  it("is remembered for five minutes after the renewal, and forgotten once served", () => {
    const waits = new RenewalWaits()
    waits.decide("s", home(), closed(5), 10, T0)
    waits.decide("t", home(), closed(5), 10, T0)
    expect(waits.view(T0 + MIN)).toEqual([
      { key: "s", account: "a", renewsAt: T0 + 5 * MIN, since: T0 }, { key: "t", account: "a", renewsAt: T0 + 5 * MIN, since: T0 },
    ])
    expect(waits.renewed("s", T0 + 5 * MIN - 1)).toBeUndefined()
    expect(waits.renewed("s", T0 + 5 * MIN)).toBe("a")
    expect(waits.view(T0 + 5 * MIN)).toEqual([])
    waits.served("s")
    expect(waits.renewed("s", T0 + 6 * MIN)).toBeUndefined()
    expect(waits.renewed("t", T0 + 10 * MIN)).toBeUndefined()
    expect(waits.renewed(null, T0 + 6 * MIN)).toBeUndefined()
  })

  it("ends for whoever waits when a person picks another account, and for nobody who comes later", () => {
    const waits = new RenewalWaits()
    waits.decide("s", home(), closed(8), 10, T0)
    waits.release()
    expect(waits.view(T0)).toEqual([])
    expect(waits.decide("s", home(), closed(7), 10, T0)).toBeUndefined()
    expect(waits.decide("t", home(), closed(8), 10, T0)).toBeDefined()
    expect(waits.decide("s", home({ account: "b" }), closed(8), 10, T0)).toBeDefined()
  })

  it("takes whole minutes from 0 to 20", () => {
    expect([0, 10, 20, 21, -1, 1.5, "10", null, undefined].map(parseRenewalWaitMinutes)).toEqual([0, 10, 20, undefined, undefined, undefined, undefined, undefined, undefined])
  })
})
