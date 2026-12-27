/** The pure account choice behind active+priority: `proxy/sessionAdmission.ts`. */
import { describe, expect, it } from "bun:test"
import { describePlacement, identifyPlacement, modelWeightOf, SessionPlacement } from "../proxy/sessionPlacement"
import type { UsageStep } from "../telemetry/types"
import { expectedUse, requestSize, SessionAdmission, unitsOf, type AdmissionAccount, type AdmissionRequest } from "../proxy/sessionAdmission"

const MIN = 60_000
const HOUR = 60 * MIN
const T0 = Date.UTC(2026, 11, 26, 12)
const small = (id: string, extra: Partial<AdmissionAccount> = {}): AdmissionAccount => ({ id, planWeight: 6.25, ...extra })
const large = (id: string, extra: Partial<AdmissionAccount> = {}): AdmissionAccount => ({ id, planWeight: 20, ...extra })

function setup(accounts: readonly AdmissionAccount[]) {
  const admission = new SessionAdmission()
  const read = (id: string, at: number, five: number | null, week = 0.2) => {
    if (five !== null) admission.observeReading({ account: id, window: "five_hour", utilization: five, resetsAt: T0 + 5 * HOUR, at })
    admission.observeReading({ account: id, window: "seven_day", utilization: week, resetsAt: T0 + 100 * HOUR, at })
  }
  for (const a of accounts) read(a.id, T0, (a.planWeight ?? 0) > 6.25 ? null : 0)
  const place = (key: string | null, tokens: number, now = T0, extra: Partial<AdmissionRequest> = {}) =>
    admission.place({ key, now, size: tokens * 3.5, accounts, ...extra })!
  /** An answer: everything but `grew` tokens read from cache, or all written after a move. */
  const answer = (key: string | null, account: string, tokens: number, at: number, written = 2_000, extra = {}) =>
    admission.observeStep({ key, account, at, size: tokens * 3.5, tokens: { input: 0, output: 500, cacheRead: tokens - written, cacheWrite: written }, ...extra })
  return { admission, read, place, answer }
}

describe("a home", () => {
  it("is the first account in the order with room, and stays when the order changes", () => {
    const accounts = [small("a"), small("b")]
    const { place, answer } = setup(accounts)
    expect(place("s", 200_000)).toMatchObject({ account: "a", moment: "new", choice: "fits" })
    answer("s", "a", 200_000, T0 + MIN, 200_000)
    expect(place("s", 201_000, T0 + 2 * MIN, { accounts: [...accounts].reverse() })).toMatchObject({ account: "a", moment: "resident", choice: "home", moveCost: 0 })
  })

  it("is chosen anew right after a compaction and once the cache is cold, never in between", () => {
    const { place, answer } = setup([small("a"), small("b")])
    place("s", 600_000)
    answer("s", "a", 600_000, T0, 600_000)
    const reversed = { accounts: [small("b"), small("a")] }
    expect(place("s", 610_000, T0 + 59 * MIN, reversed).account).toBe("a")
    expect(place("s", 60_000, T0 + 59 * MIN, reversed)).toMatchObject({ account: "b", moment: "compacted" })

    const other = setup([small("a"), small("b")])
    other.place("s", 300_000)
    other.answer("s", "a", 300_000, T0, 300_000)
    expect(other.place("s", 300_000, T0 + 61 * MIN, reversed)).toMatchObject({ account: "b", moment: "cold" })
  })

  it("respects a five-minute cache", () => {
    const { place, answer } = setup([small("a"), small("b")])
    place("s", 300_000)
    answer("s", "a", 300_000, T0, 300_000, { cacheTtlMs: 5 * MIN })
    expect(place("s", 300_000, T0 + 6 * MIN).moment).toBe("cold")
  })

  it("survives missing and stale usage readings", () => {
    const { place, answer } = setup([small("a"), small("b")])
    place("s", 300_000)
    for (let m = 0; m <= 180; m += 30) answer("s", "a", 300_000, T0 + m * MIN)
    expect(place("s", 300_000, T0 + 190 * MIN)).toMatchObject({ account: "a", moment: "resident" })
  })

  it("survives a closure during which the session asked for nothing, while its cache is warm", () => {
    const { place, answer } = setup([small("a"), small("b")])
    place("s", 300_000)
    answer("s", "a", 300_000, T0, 300_000)
    place("other", 100_000, T0 + 2 * MIN, { accounts: [small("b")] })
    expect(place("s", 300_000, T0 + 4 * MIN).account).toBe("a")
  })

  it("does not pull a session back once it has moved", () => {
    const { place, answer } = setup([small("a"), small("b")])
    place("s", 300_000)
    answer("s", "a", 300_000, T0, 300_000)
    expect(place("s", 300_000, T0 + MIN, { accounts: [small("b")] })).toMatchObject({ account: "b", from: "a", moment: "closed" })
    answer("s", "b", 300_000, T0 + 2 * MIN, 300_000)
    expect(place("s", 300_000, T0 + 3 * MIN).account).toBe("b")
  })

  it("is not undone by a late answer from the account the session left", () => {
    const { admission, place, answer } = setup([small("a"), small("b")])
    place("s", 300_000)
    answer("s", "a", 300_000, T0, 300_000)
    place("s", 300_000, T0 + MIN, { accounts: [small("b")] })
    answer("s", "a", 300_000, T0 + 2 * MIN)
    expect(admission.homeOf("s")).toBe("b")
  })

  it("is taken from the stored route when the ledger is empty", () => {
    const { place } = setup([small("a"), small("b")])
    expect(place("s", 500_000, T0, { knownHome: "b" })).toMatchObject({ account: "b", moment: "resident" })
  })
})

describe("room", () => {
  it("gives a small account a few big sessions and sends the rest on, though all arrive in one second", () => {
    const accounts = [small("tiny"), large("big1"), large("big2")]
    const { place } = setup(accounts)
    const homes = Array.from({ length: 30 }, (_, i) => place(`s${i}`, 600_000, T0 + i * 10).account)
    const onTiny = homes.filter(h => h === "tiny").length
    expect(onTiny).toBeGreaterThan(1)
    // 80M a window, about 5.3M for a new session of this size.
    expect(onTiny).toBeLessThan(16)
    expect(homes.slice(onTiny).includes("tiny")).toBe(false)
    expect(homes.filter(h => h === "big1").length).toBeGreaterThan(0)
  })

  it("never commits more than a window holds while another account has room", () => {
    const accounts = [small("a"), small("b"), large("c"), large("d")]
    const { admission, place } = setup(accounts)
    for (let i = 0; i < 25; i++) place(`s${i}`, 400_000, T0 + i)
    for (const view of admission.view(accounts, T0 + 100)) {
      for (const w of view.windows) expect(w.used + w.committed).toBeLessThanOrEqual(w.capacity)
    }
  })

  it("places each resident of a closing account separately", () => {
    const all = [small("closing"), small("b"), large("c"), large("d")]
    const { admission, place, answer } = setup(all)
    for (let i = 0; i < 24; i++) answer(`s${i}`, "closing", 500_000, T0 + i, 2_000)
    const open = all.slice(1)
    const homes = Array.from({ length: 24 }, (_, i) => place(`s${i}`, 500_000, T0 + MIN, { accounts: open }))
    expect(homes.every(p => p.moment === "closed" && p.from === "closing")).toBe(true)
    expect(new Set(homes.map(p => p.account)).size).toBeGreaterThan(1)
    for (const view of admission.view(open, T0 + MIN)) {
      for (const w of view.windows) expect(w.used + w.committed).toBeLessThanOrEqual(w.capacity)
    }
  })

  it("moves the booking on when the chosen account refuses", () => {
    const accounts = [small("a"), small("b")]
    const { admission, place } = setup(accounts)
    expect(place("s", 400_000).account).toBe("a")
    expect(place("s", 400_000, T0, { accounts: accounts.slice(1) }).account).toBe("b")
    const [a, b] = admission.view(accounts, T0)
    expect(a!.residents).toHaveLength(0)
    expect(b!.residents.map(r => r.key)).toEqual(["s"])
  })

  it("stops at the limit published for an account, and before it closes", () => {
    const limited = setup([small("a", { limits: { seven_day: 0.21 } }), small("b")])
    expect(limited.place("s", 600_000)).toMatchObject({ account: "b", passedOver: [{ account: "a", why: "no_room" }] })
    const closing = setup([small("a", { closesAt: T0 + 5 * MIN }), small("b")])
    expect(closing.place("s", 600_000)).toMatchObject({ account: "b", passedOver: [{ account: "a", why: "reload_too_large" }] })
  })

  it("spends the end of a week that would be lost, though it closes soon and to the last percent", () => {
    const soon = { closesAt: T0 + 5 * MIN, limits: { seven_day: 0.9 } }
    const { read, place } = setup([small("lost", { ...soon, useUpFirst: true }), small("b")])
    read("lost", T0 + 1, 0.5, 0.88)
    expect(place("s", 600_000, T0 + 2)).toMatchObject({ account: "lost", choice: "fits" })
    expect(place("t", 600_000, T0 + 2, { accounts: [small("lost", soon), small("b")] })).toMatchObject({ account: "b" })
  })

  it("counts use from elsewhere when a new reading shows it", () => {
    const { read, place } = setup([small("a"), small("b")])
    read("a", T0 + MIN, 0.95)
    expect(place("s", 300_000, T0 + 2 * MIN).account).toBe("b")
  })

  it("does not project a jump between two close readings", () => {
    const { read, place } = setup([small("a"), small("b")])
    read("a", T0 + 1_000, 0.5)
    expect(place("s", 300_000, T0 + 2_000).account).toBe("a")
  })

  it("prefers proven room to a stale reading, and takes the stale one when nothing else fits", () => {
    const accounts = [small("stale"), small("fresh")]
    const { read, place } = setup(accounts)
    read("fresh", T0 + HOUR, 0.1)
    expect(place("s1", 200_000, T0 + HOUR)).toMatchObject({ account: "fresh", passedOver: [{ account: "stale", why: "unproven" }] })
    expect(place("s2", 200_000, T0 + HOUR, { accounts: [small("stale")] }).account).toBe("stale")
  })

  it("always names an account: the one with the most room when nothing fits", () => {
    const { read, place } = setup([small("a"), small("b")])
    read("a", T0 + MIN, 0.99)
    read("b", T0 + MIN, 0.93)
    expect(place("s", 900_000, T0 + 2 * MIN)).toMatchObject({ account: "b", choice: "most_room" })
    expect(new SessionAdmission().place({ key: "s", now: T0, size: 1, accounts: [] })).toBeUndefined()
  })
})

describe("who moves whom", () => {
  it("a force takes every session, warm ones included", () => {
    const { place, answer } = setup([small("a"), small("b")])
    place("s", 300_000)
    answer("s", "a", 300_000, T0, 300_000)
    expect(place("s", 300_000, T0 + MIN, { forced: "b" })).toMatchObject({ account: "b", choice: "forced" })
    expect(place("n", 300_000, T0 + MIN, { forced: "b" }).account).toBe("b")
    expect(place("m", 300_000, T0 + MIN, { forced: "gone" }).choice).toBe("fits")
  })

  it("a subagent is placed for itself and leaves its parent where it is", () => {
    const { admission, place, answer } = setup([small("a"), small("b")])
    place("parent", 800_000)
    answer("parent", "a", 800_000, T0, 800_000)
    const child = place("parent#explore", 40_000, T0 + MIN, { accounts: [small("b"), small("a")], besideKey: "parent" })
    expect(child).toMatchObject({ account: "b", moment: "new" })
    answer("parent#explore", "b", 40_000, T0 + 2 * MIN, 40_000)
    expect(admission.homeOf("parent")).toBe("a")
  })

  it("an agent that carries its parent's history starts beside it", () => {
    const { place, answer } = setup([small("a"), small("b")])
    place("parent", 800_000)
    answer("parent", "a", 800_000, T0, 800_000)
    expect(place("parent#compaction", 790_000, T0 + MIN, { accounts: [small("b"), small("a")], besideKey: "parent" })).toMatchObject({ account: "a", choice: "beside" })
  })

  it("a side call follows the conversation and never moves it", () => {
    const { admission, place, answer } = setup([small("a"), small("b")])
    place("s", 300_000)
    answer("s", "a", 300_000, T0, 300_000)
    expect(place("s", 2_000, T0 + MIN, { sideCall: true }).account).toBe("a")
    expect(place("s", 2_000, T0 + MIN, { sideCall: true, accounts: [small("b")] }).account).toBe("b")
    expect(admission.homeOf("s")).toBe("a")
    expect(place("unknown", 2_000, T0 + MIN, { sideCall: true }).account).toBe("a")
    expect(admission.homeOf("unknown")).toBeUndefined()
  })

  it("a small request on another model, or under a shared key, is no compaction", () => {
    const { admission, place, answer } = setup([small("a"), small("b")])
    const reversed = { accounts: [small("b"), small("a")] }
    place("s", 300_000, T0, { model: "opus" })
    answer("s", "a", 300_000, T0, 300_000, { model: "opus" })
    expect(place("s", 5_000, T0 + MIN, { ...reversed, model: "haiku" }).account).toBe("a")
    answer("s", "a", 5_000, T0 + MIN, 5_000, { model: "haiku" })
    expect(place("s", 301_000, T0 + 2 * MIN, { ...reversed, model: "opus" })).toMatchObject({ account: "a", moment: "resident" })

    place("fp:x", 300_000)
    answer("fp:x", "a", 300_000, T0, 300_000, { sharedKey: true })
    expect(place("fp:x", 5_000, T0 + MIN, { ...reversed, sharedKey: true }).account).toBe("a")
    expect(admission.homeOf("fp:x")).toBe("a")
  })
})

describe("the 24-hour account of rereads", () => {
  it("keeps rereads caused by a move apart from those after a cold cache", () => {
    const accounts = [small("a"), small("b")]
    const { admission, answer } = setup(accounts)
    answer("s", "a", 100_000, T0, 100_000)
    answer("s", "b", 100_000, T0 + 10 * MIN, 100_000)
    answer("s", "b", 100_000, T0 + 3 * HOUR, 100_000)
    const [a, b] = admission.view(accounts, T0 + 3 * HOUR)
    expect(a!.last24h).toMatchObject({ movedUnits: 0, coldUnits: 0, changes: 0 })
    expect(b!.last24h).toMatchObject({ movedUnits: 200_000, coldUnits: 200_000, changes: 1 })
    expect(admission.view(accounts, T0 + 30 * HOUR)[1]!.last24h.units).toBe(0)
  })

  it("does not call a compaction or new content a reread", () => {
    const accounts = [small("a"), small("b")]
    const { admission, answer } = setup(accounts)
    answer("s", "a", 500_000, T0, 500_000)
    answer("s", "a", 520_000, T0 + MIN, 20_000)
    answer("s", "b", 60_000, T0 + 2 * MIN, 60_000)
    expect(admission.view(accounts, T0 + 3 * MIN).map(v => v.last24h.movedUnits)).toEqual([0, 0])
  })
})

describe("after a restart", () => {
  const step = (minutes: number, profileId: string, tokens: number, extra: Partial<UsageStep> = {}): UsageStep => ({
    timestamp: T0 + minutes * MIN, adapter: "opencode", profileId, sessionKey: "opencode:s", clientSessionId: "s", keepalive: false, model: "claude-opus-5-6",
    inputTokens: 0, outputTokens: 500, cacheReadInputTokens: tokens - 2_000, cacheCreationInputTokens: 2_000, ...extra,
  })
  const identity = (sessionId: string, tokens: number) => identifyPlacement({
    adapter: "opencode", sessionId, rootId: sessionId, clientId: sessionId, fingerprintKey: null, sideCall: false, fiveMinuteCache: false,
    body: { model: "claude-opus-5-6", messages: "x".repeat(tokens * 3.5) },
  })
  const open = { now: T0 + 20 * MIN, accounts: ["first", "b", "renamed"], reserves: true, limits: true }

  it("sessions keep the homes telemetry shows, rows without a session key included", () => {
    const placement = new SessionPlacement(() => ({ factsOf: () => ({ planWeight: 20, observations: [] }) }))
    placement.restore([
      step(0, "first", 300_000), step(5, "b", 301_000), step(6, "first", 9_000, { sessionKey: "" }),
      step(7, "old-name", 200_000, { sessionKey: undefined, clientSessionId: "t" }),
    ], id => id === "old-name" ? "renamed" : id)
    expect(placement.place(identity("s", 302_000), open)).toMatchObject({ account: "b", moment: "resident" })
    expect(placement.place(identity("t", 200_000), open)).toMatchObject({ account: "renamed", moment: "resident" })
    expect(placement.place(identity("new", 50_000), open)).toMatchObject({ account: "first", moment: "new" })
  })

  it("facts are read once for a decision and not at all for a session that stays", () => {
    let reads = 0
    const asked: string[] = []
    const placement = new SessionPlacement(() => { reads++; return { factsOf: id => { asked.push(id); return { planWeight: 20, observations: [] } } } })
    const who = identity("s", 200_000)
    const home = placement.place(who, open)!.account
    placement.served(who, home, { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 200_000 }, open.now, false)
    expect({ reads, asked }).toEqual({ reads: 1, asked: [...open.accounts] })
    for (let i = 1; i <= 5; i++) placement.place(identity("s", 200_000 + i), { ...open, now: open.now + i * MIN })
    placement.place(identity("t", 200_000), { ...open, forced: "b" })
    expect(reads).toBe(1)
  })

  it("a keepalive beat keeps a session's cache warm and changes nothing else, read back or as it happens", () => {
    const beat = { sessionKey: "opencode:s", clientSessionId: undefined, keepalive: true, cacheReadInputTokens: 300_000, cacheCreationInputTokens: 0, outputTokens: 0 }
    const later = { ...open, now: T0 + 100 * MIN }
    const make = (...steps: UsageStep[]) => {
      const placement = new SessionPlacement(() => ({ factsOf: () => ({ planWeight: 20, observations: [] }) }))
      placement.restore(steps)
      return placement
    }
    const turn = step(0, "b", 300_000)
    expect(make(turn).place(identity("s", 301_000), later)).toMatchObject({ account: "first", moment: "cold" })
    expect(make(turn, step(55, "b", 0, beat)).place(identity("s", 301_000), later)).toMatchObject({ account: "b", moment: "resident" })
    // One on an account the session has left says nothing about its home.
    expect(make(turn, step(55, "first", 0, beat)).place(identity("s", 301_000), later)).toMatchObject({ moment: "cold" })

    const live = make(turn)
    live.keptWarm("opencode:s", "b", "claude-opus-5-6", { input_tokens: 3, cache_read_input_tokens: 300_000 }, T0 + 55 * MIN)
    const account = live.view(["b"], T0 + 56 * MIN)[0]!
    expect(account.residents).toMatchObject([{ lastAt: T0, warmUntil: T0 + 115 * MIN, context: 300_000 }])
    expect(account.last24h).toMatchObject({ units: 298_000 * 0.1 + 2_000 * 2 + 500 * 5 + 3 + 30_000, movedUnits: 0, coldUnits: 0, changes: 0 })
    expect(live.place(identity("s", 301_000), later)).toMatchObject({ account: "b", moment: "resident" })
  })

  it("a rename takes the residents along", () => {
    const placement = new SessionPlacement(() => ({ factsOf: () => ({ planWeight: 20, observations: [] }) }))
    placement.restore([step(0, "a", 300_000)])
    placement.renameAccount("a", "b")
    expect(placement.place(identity("s", 300_000), open)).toMatchObject({ account: "b", moment: "resident" })
  })

  it("says in words what it did", () => {
    const placement = new SessionPlacement(() => ({ limitsGap: "old", factsOf: id => ({ planWeight: 6.25, observations: [], limit: id === "first" ? { sevenDay: 0.1 } : undefined }) }))
    const who = identity("s", 120_000)
    expect(describePlacement(who, placement.place(who, open)!)).toMatch(/^opencode:s -> b: a new session, about 1\d\dk tokens to load; first in the order with room, .*Passed over: first \(no room\), .*\. Counted without the supervisor's account limits \(older than 15 minutes\)/)
    expect([modelWeightOf("claude-opus-5-6"), modelWeightOf("claude-fable-5-2"), modelWeightOf("claude-novel-1")]).toEqual([1, 2, 1])
  })
})

describe("estimates", () => {
  it("learns what a percent holds from its own traffic, within a factor of two", () => {
    const accounts = [small("a")]
    const { admission, read, place, answer } = setup(accounts)
    place("s", 1_000)
    const before = admission.unitsPerPoint("five_hour", 6.25)
    for (let i = 1; i <= 4; i++) {
      answer(null, "a", 3_000_000, T0 + i * 10 * MIN - MIN, 3_000_000)
      read("a", T0 + i * 10 * MIN, i * 0.06)
    }
    expect(admission.unitsPerPoint("five_hour", 6.25)).toBeCloseTo(6_002_500 / 6, -3)
    expect(before).toBe(800_000)
  })

  it("expects less of an idle session and more of one that has compacted often", () => {
    const base = { rate: 2_000_000, ageMs: 10 * HOUR, idleMs: 0, compactions: 0 }
    expect(expectedUse({ ...base, idleMs: 2 * HOUR }, HOUR)).toBeLessThan(expectedUse(base, HOUR) / 2)
    expect(expectedUse({ ...base, compactions: 4 }, 5 * HOUR)).toBeGreaterThan(expectedUse(base, 5 * HOUR))
    expect(expectedUse(base, 0)).toBe(0)
  })

  it("counts text and not media bytes or thinking", () => {
    expect(requestSize({ messages: [{ role: "user", content: "abcd" }] })).toBe("role".length + "user".length + "content".length + 4)
    expect(requestSize({ messages: [{ type: "image", source: { data: "x".repeat(1e6) } }, { type: "thinking", thinking: "x".repeat(1e6) }] })).toBe(5600)
    expect(unitsOf({ input: 10, output: 10, cacheRead: 10, cacheWrite: 10 }, 2)).toBe(162)
  })
})

describe("the outlook", () => {
  /** An account with `five` and `week` used, read at T0. */
  const pool = (accounts: readonly AdmissionAccount[], five: number, week: number) => {
    const admission = new SessionAdmission()
    for (const { id } of accounts) {
      admission.observeReading({ account: id, window: "five_hour", utilization: five, resetsAt: T0 + 3 * HOUR, at: T0 })
      admission.observeReading({ account: id, window: "seven_day", utilization: week, resetsAt: T0 + 100 * HOUR, at: T0 })
    }
    return admission
  }
  const spend = (admission: SessionAdmission, units: number, at: number) =>
    admission.observeStep({ key: null, account: "elsewhere", at, tokens: { input: units, output: 0, cacheRead: 0, cacheWrite: 0 } })

  it("counts the hours at the rate of the last two hours, and windows that renew meanwhile", () => {
    // A five-hour window holds 80M here, a week 740M. 40M an hour.
    const half = pool([small("a")], 0.5, 0.2)
    spend(half, 80_000_000, T0 - MIN)
    expect(half.outlook([small("a")], T0)).toEqual({ hoursLeft: 1, atLeast: false, unmeasured: [] })
    // 10M an hour: 40M last past the renewal in three hours, then 80M every five.
    const slow = pool([small("a")], 0.5, 0.2)
    spend(slow, 20_000_000, T0 - MIN)
    expect(slow.outlook([small("a")], T0)).toEqual({ hoursLeft: 24, atLeast: true, unmeasured: [] })
    // The week's limit ends it although the five hours renew: 74M left of it.
    expect(slow.outlook([small("a", { limits: { seven_day: 0.3 } })], T0)).toEqual({ hoursLeft: 7.4, atLeast: false, unmeasured: [] })
    expect(slow.outlook([small("a", { closesAt: T0 + 2 * HOUR })], T0).hoursLeft).toBe(2)
  })

  it("says 24 hours where nothing is used, 0 without room, and nothing without a reading", () => {
    const quiet = pool([small("a")], 0.5, 0.2)
    expect(quiet.outlook([small("a")], T0)).toEqual({ hoursLeft: 24, atLeast: true, unmeasured: [] })
    expect(quiet.outlook([small("a", { limits: { seven_day: 0.2 } })], T0)).toEqual({ hoursLeft: 0, atLeast: false, unmeasured: [] })
    expect(quiet.outlook([], T0)).toEqual({ hoursLeft: 0, atLeast: false, unmeasured: [] })
    expect(quiet.outlook([small("new")], T0)).toEqual({ hoursLeft: null, atLeast: false, unknownBecause: "no_reading", unmeasured: ["new"] })
    expect(quiet.outlook([small("a"), small("new")], T0)).toEqual({ hoursLeft: 24, atLeast: true, unmeasured: ["new"] })
    expect(quiet.outlook([small("a")], T0 + 20 * MIN).hoursLeft).toBeNull()
  })

  it("counts what others use at its full pace from the first hour on", () => {
    const shared = pool([small("a")], 0.1, 0.1)
    // Ten more points of the five hours in one hour, none of it from here: 8M an hour, and 8M are left below the limit.
    const at = T0 + HOUR
    shared.observeReading({ account: "a", window: "five_hour", utilization: 0.2, resetsAt: T0 + 3 * HOUR, at, planWeight: small("a").planWeight })
    shared.observeReading({ account: "a", window: "seven_day", utilization: 0.11, resetsAt: T0 + 100 * HOUR, at })
    expect(shared.outlook([small("a", { limits: { five_hour: 0.3 } })], at).hoursLeft).toBeCloseTo(1, 1)
  })

  it("remembers the work that has just moved away", () => {
    const left = pool([small("a")], 0.5, 0.2)
    for (let hour = 3; hour <= 22; hour++) spend(left, 40_000_000, T0 - hour * HOUR)
    // Nothing for three hours: 800M over 22 hours, 36M an hour, against 40M left.
    expect(left.outlook([small("a")], T0).hoursLeft).toBeCloseTo(1.1, 5)
  })

  it("knows when a session's cache expires, an agent's under the same id only when there is no other", () => {
    const { admission, answer } = setup([small("a")])
    answer("opencode:s#explore", "a", 9_000, T0)
    expect(admission.sessionOutlook("s")).toEqual({ account: "a", at: T0, warmUntil: T0 + HOUR, contextTokens: 9_000 })
    answer("opencode:s", "a", 200_000, T0 + MIN)
    answer("opencode:s#explore", "a", 9_500, T0 + 2 * MIN)
    expect(admission.sessionOutlook("s")).toEqual({ account: "a", at: T0 + MIN, warmUntil: T0 + 61 * MIN, contextTokens: 200_000 })
    admission.observeStep({ key: "opencode:s", account: "a", at: T0 + 56 * MIN, keepalive: true, tokens: { input: 3, output: 0, cacheRead: 200_000, cacheWrite: 0 } })
    expect(admission.sessionOutlook("s")!.warmUntil).toBe(T0 + 116 * MIN)
    expect(admission.sessionOutlook("other")).toBeUndefined()
  })
})

describe("a week about to be lost in a quiet hour", () => {
  const expiring = (over: Partial<AdmissionAccount> = {}) => small("loaner", { useUpFirst: true, closesAt: T0 + 7 * HOUR, ...over })
  /** A session with 4M units an hour and 600k tokens at home on `own`, both accounts read, watched for two hours. */
  const busy = (loanerUsed = 0.1) => {
    const admission = new SessionAdmission()
    const step = (key: string, at: number, account = "own") => admission.observeStep({
      key, account, at, size: 2_100_000, tokens: { input: 0, output: 20_000, cacheRead: 598_000, cacheWrite: 2_000 },
    })
    const ask = (key: string, now: number) => ({ key, now, size: 2_100_000, accounts: [{ id: "loaner" }, { id: "own" }] })
    const read = (now: number) => {
      for (const [id, used] of [["loaner", loanerUsed], ["own", 0.2]] as const) for (const window of ["five_hour", "seven_day"] as const) {
        admission.observeReading({ account: id, window, utilization: used, resetsAt: now + (window === "five_hour" ? 4 : 8) * HOUR, at: now })
      }
    }
    admission.pull(ask("s", T0 - 2 * HOUR), () => [])
    for (const key of ["s", "s2"]) for (let m = 120; m >= 0; m -= 2) step(key, T0 - m * MIN)
    read(T0)
    return { admission, step, ask, read, accounts: (over?: Partial<AdmissionAccount>) => () => [expiring(over), small("own")] }
  }

  it("moves one busy session, and the next one after three minutes", () => {
    const { admission, ask, accounts, step, read } = busy()
    expect(admission.pull(ask("s", T0), accounts())).toMatchObject({ account: "loaner", from: "own", moment: "resident", choice: "pulled" })
    expect(admission.homeOf("s")).toBe("loaner")
    expect(admission.pull(ask("s2", T0 + MIN), accounts())).toBeUndefined()
    step("s", T0 + MIN, "loaner")
    read(T0 + 3 * MIN)
    expect(admission.pull(ask("s2", T0 + 3 * MIN), accounts())?.account).toBe("loaner")
    // It lives there now, and once is enough for one window.
    expect(admission.pull(ask("s", T0 + 10 * MIN), accounts())).toBeUndefined()
  })

  it("leaves it where it is when it would not pay, not fit, or not be needed", () => {
    const stays = (setup: ReturnType<typeof busy>, over?: Partial<AdmissionAccount>, request: object = {}) =>
      expect(setup.admission.pull({ ...setup.ask("s", T0), ...request }, setup.accounts(over))).toBeUndefined()
    stays(busy(), { useUpFirst: false })
    stays(busy(), { closesAt: T0 + 30 * MIN })
    stays(busy(0.95))
    stays(busy(), {}, { forced: "own" })
    stays(busy(), {}, { sideCall: true })
    stays(busy(), {}, { sharedKey: true })
    // Idle until its cache expired: it is placed the ordinary way.
    const idle = busy()
    idle.read(T0 + 2 * HOUR)
    expect(idle.admission.pull(idle.ask("s", T0 + 2 * HOUR), idle.accounts())).toBeUndefined()
    // Enough new sessions come by themselves.
    const crowd = busy()
    for (let i = 0; i < 20; i++) crowd.admission.place({ key: `new${i}`, now: T0 - 30 * MIN + i, size: 2_100_000, accounts: [small("own")] })
    stays(crowd)
  })

  it("does nothing in the first hour, when it is not known what comes by itself", () => {
    const fresh = new SessionAdmission()
    const { ask, accounts } = busy()
    fresh.observeStep({ key: "s", account: "own", at: T0 - 2 * MIN, tokens: { input: 0, output: 20_000, cacheRead: 598_000, cacheWrite: 2_000 } })
    fresh.observeStep({ key: "s", account: "own", at: T0 - MIN, tokens: { input: 0, output: 20_000, cacheRead: 598_000, cacheWrite: 2_000 } })
    expect(fresh.pull(ask("s", T0), accounts())).toBeUndefined()
  })

  it("goes back to its cache when the account refuses the first turn", () => {
    const { admission, ask, accounts } = busy()
    admission.pull(ask("s", T0), accounts())
    expect(admission.place({ ...ask("s", T0 + 1000), accounts: [small("other"), small("own")] })).toMatchObject({ account: "own", choice: "home" })
    expect(admission.homeOf("s")).toBe("own")
  })
})
