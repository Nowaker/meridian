/** A loaner opened four minutes at a time: `proxy/loanerExceptions.ts`. */
import { describe, expect, it } from "bun:test"
import { LOANER_EXCEPTION_MAX_MS, LoanerExceptionStore } from "../proxy/loanerExceptions"

const T0 = Date.UTC(2026, 11, 27, 12)
const S = 1000
const map = (extra: object = {}) => ({ version: 1, observedAt: T0, validUntil: T0 + LOANER_EXCEPTION_MAX_MS, profiles: { loaner: { sevenDay: 0.9 } }, ...extra })
const reading = (utilization: number | null, extra: object = {}) => ({ utilization, resetsAt: T0 + 3_600 * S, observedAt: T0, ...extra })

function opened(raw: unknown, options: { at?: number; reason?: string | undefined; readings?: object[]; five?: object[]; managed?: string[] } = {}): string[] {
  const store = new LoanerExceptionStore()
  store.set(raw, T0)
  return [...store.open({
    now: options.at ?? T0 + S, managed: options.managed ?? ["loaner", "other"], reasonOf: () => "reason" in options ? options.reason : "loaner-gate",
    readings: (_id, window) => (window === "seven_day" ? options.readings ?? [reading(0.7)] : options.five ?? []) as never,
  }).keys()]
}

describe("a loaner exception", () => {
  it("opens the named, excluded loaner until validUntil and not a moment longer", () => {
    expect(opened(map())).toEqual(["loaner"])
    expect(opened(map(), { at: T0 + LOANER_EXCEPTION_MAX_MS - 1 })).toEqual(["loaner"])
    expect(opened(map(), { at: T0 + LOANER_EXCEPTION_MAX_MS })).toEqual([])
    expect(opened(map(), { managed: ["other"] })).toEqual([])
  })

  it("closes at its share of the week by the newest reading", () => {
    expect(opened(map(), { readings: [reading(0.89)] })).toEqual(["loaner"])
    expect(opened(map(), { readings: [reading(0.9)] })).toEqual([])
    expect(opened(map(), { readings: [reading(0.5, { observedAt: T0 - 60 * S }), reading(0.95)] })).toEqual([])
    expect(opened(map({ profiles: { loaner: { sevenDay: 0.6 } } }))).toEqual([])
  })

  it("stays closed without a reading that proves room", () => {
    for (const readings of [[], [reading(null)], [reading(0.1, { observedAt: T0 - 10 * 60 * S })], [reading(0.1, { resetsAt: T0 })], [reading(0.1, { resetsAt: null })]]) {
      expect(opened(map(), { readings })).toEqual([])
    }
  })

  it("counts the five hours only where the map names them", () => {
    const small = map({ profiles: { loaner: { sevenDay: 0.9, fiveHour: 0.9 } } })
    expect(opened(small, { five: [reading(0.89)] })).toEqual(["loaner"])
    expect(opened(small, { five: [reading(0, { resetsAt: null })] })).toEqual(["loaner"])
    expect(opened(small, { five: [reading(1, { resetsAt: T0, observedAt: T0 - 3_600 * S })] })).toEqual(["loaner"])
    expect(opened(small, { five: [reading(0.9)] })).toEqual([])
    expect(opened(small, { five: [reading(0.1, { observedAt: T0 - 11 * 60 * S })] })).toEqual([])
    expect(opened(small, { five: [] })).toEqual([])
    expect(opened(map(), { five: [reading(1)] })).toEqual(["loaner"])
  })

  it("lifts a loaner gate or an exclusion without evidence, and no other reason", () => {
    for (const reason of ["loaner-gate", "unmeasured-loaner", "unmeasured-loaner-cap", undefined]) expect(opened(map(), { reason })).toEqual(["loaner"])
    for (const reason of ["spent", "usage-reserve", "weekly-reserve", "extra-usage", "cybersec-preserved"]) expect(opened(map(), { reason })).toEqual([])
  })

  it("refuses a map it cannot trust and keeps the one it has", () => {
    const store = new LoanerExceptionStore()
    store.set(map(), T0)
    const bad: [unknown, string][] = [
      ["text", "invalid"], [map({ version: 2 }), "invalid"], [map({ profiles: { loaner: { sevenDay: 0.91 } } }), "invalid"], [map({ profiles: { loaner: {} } }), "invalid"], [map({ profiles: { loaner: { sevenDay: 0.9, fiveHour: 1 } } }), "invalid"],
      [map({ observedAt: T0 + 60 * S }), "dated in the future"], [map({ observedAt: T0 - 60 * S, validUntil: T0 }), "already over"],
      [map({ validUntil: T0 + LOANER_EXCEPTION_MAX_MS + 1 }), "valid for too long"], [map({ observedAt: T0 - S, validUntil: T0 + S }), "older than one already seen"],
    ]
    for (const [raw, why] of bad) {
      expect(store.refuse(raw, T0)).toBe(why)
      store.set(raw, T0)
      expect(store.current(T0)).toEqual(map() as never)
    }
    store.set(null, T0)
    expect(store.current(T0)).toBeUndefined()
  })
})
