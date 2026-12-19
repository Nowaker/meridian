/**
 * The banked-reset auto-redeem policy (chatgpt/resetPolicy.ts), the
 * scheduler that acts on it (chatgpt/resetScheduler.ts), and the redeemer's
 * outcomes it depends on (chatgpt/resetRedeem.ts), against a fake chatgpt.com.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { planSeatReset, type ResetAutoRedeemSettings, type SeatResetInput } from "../proxy/chatgpt/resetPolicy"
import { createResetRedeemer, RESET_RETRY_AFTER_REFUSAL_MS, resetCreditKey, type ResetAttempt } from "../proxy/chatgpt/resetRedeem"
import { createResetScheduler, type ResetEvent } from "../proxy/chatgpt/resetScheduler"
import { redeemRequestId } from "../proxy/chatgpt/resetCredits"
import type { CodexUsageWindow } from "../proxy/codex/types"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 10, 28, 12)
const SEAT = "user-1__workspace-1"
const SETTINGS: ResetAutoRedeemSettings = { enabled: true, nearEmptyPoints: 0.5, safetyMarginHours: 2, askAheadHours: 6, renewalWaitHours: 24 }

const weekly = (utilization: number, resetsIn: number): CodexUsageWindow => ({ type: "7d", utilization, resetsAt: NOW + resetsIn, limitWindowSeconds: 604_800 })
const fiveHour = (utilization: number): CodexUsageWindow => ({ type: "5h", utilization, resetsAt: NOW + HOUR, limitWindowSeconds: 18_000 })
const credit = (id: string, expiresIn: number) => ({ id, status: "available", expiresAt: NOW + expiresIn })

function input(over: Partial<SeatResetInput> = {}): SeatResetInput {
  return {
    seat: SEAT, windows: [weekly(0.5, 4 * DAY)], credits: [credit("c-1", 2 * DAY)], applicable: 0,
    attempts: [], decisions: {}, settings: SETTINGS, now: NOW, ...over,
  }
}
const attempt = (id: string, outcome: ResetAttempt["outcome"], at: number): ResetAttempt => ({
  creditKey: resetCreditKey(SEAT, id), seat: SEAT, expiresAt: NOW + 2 * DAY, trigger: "usage", attemptedAt: at, outcome, error: null, settledAt: at,
})

describe("planSeatReset", () => {
  it("names no reset for a binding week nobody has drawn from since it renewed, as the seat's card does", () => {
    expect(planSeatReset(input({ windows: [weekly(0, 7 * DAY)] })).binding).toEqual({ type: "7d", utilization: 0, resetsAt: null })
    expect(planSeatReset(input({ windows: [weekly(0, 6 * DAY)] })).binding).toEqual({ type: "7d", utilization: 0, resetsAt: NOW + 6 * DAY })
  })

  it("redeems at once a seat that is out and renews after the reset's deadline", () => {
    const plan = planSeatReset(input({ windows: [weekly(1, 4 * DAY)] }))
    expect(plan).toMatchObject({ trigger: "usage", due: true, earliestRedeemAt: NOW, deadlineAt: NOW + 2 * DAY - 2 * HOUR, decision: "pending" })
    expect(plan.next).toEqual({ creditKey: resetCreditKey(SEAT, "c-1"), expiresAt: NOW + 2 * DAY })
  })

  it("treats 0.5 points left as out, and 1 point left as not yet", () => {
    expect(planSeatReset(input({ windows: [weekly(0.995, 4 * DAY)] }))).toMatchObject({ trigger: "usage", due: true })
    expect(planSeatReset(input({ windows: [weekly(0.99, 4 * DAY)] })).due).toBe(false)
  })

  it("waits for the deadline when the seat renews before it and within a day, however empty it is", () => {
    const plan = planSeatReset(input({ windows: [weekly(1, 5 * HOUR)] }))
    expect(plan).toMatchObject({ trigger: "deadline", due: false, earliestRedeemAt: NOW + 2 * DAY - 2 * HOUR })
    expect(plan.reason).toContain("before the reset's deadline")
  })

  it("never lets a 5-hour window trigger", () => {
    expect(planSeatReset(input({ windows: [fiveHour(1), weekly(0.65, 4 * DAY)], credits: [credit("c-1", DAY + 2 * HOUR)] })))
      .toMatchObject({ trigger: "deadline", due: false, earliestRedeemAt: NOW + DAY })
  })

  it("redeems at the deadline only when that gains", () => {
    expect(planSeatReset(input({ windows: [weekly(0.5, 4 * DAY)], credits: [credit("c-1", HOUR)] }))).toMatchObject({ trigger: "deadline", due: true })
    expect(planSeatReset(input({ windows: [weekly(0.1, 4 * DAY)], credits: [credit("c-1", HOUR)] }))).toMatchObject({ trigger: "none", due: false })
  })

  it("projects the usage trigger from the window's pace", () => {
    // The 7-day window started 3 days ago and is 75% used: at that pace the last 25 points go in about a day.
    const plan = planSeatReset(input({ windows: [weekly(0.75, 4 * DAY)], credits: [credit("c-1", 3 * DAY)] }))
    expect(plan.trigger).toBe("usage")
    expect(plan.due).toBe(false)
    expect(plan.earliestRedeemAt).toBeGreaterThan(NOW + 0.9 * DAY)
    expect(plan.earliestRedeemAt).toBeLessThan(NOW + 1.1 * DAY)
  })

  it("plans the soonest reset, skipping a prevented one and one that may have been spent", () => {
    const plan = planSeatReset(input({
      windows: [weekly(1, 6 * DAY)],
      credits: [credit("c-a", DAY), credit("c-b", 2 * DAY), credit("c-c", 3 * DAY)],
      decisions: { [resetCreditKey(SEAT, "c-a")]: "prevent" },
      attempts: [attempt("c-b", "indeterminate", NOW - HOUR)],
    }))
    expect(plan.next?.creditKey).toBe(resetCreditKey(SEAT, "c-c"))
  })

  it("tries a refused reset again half an hour after the refusal", () => {
    const refused = [attempt("c-1", "not_applicable", NOW - 10 * 60_000)]
    const plan = planSeatReset(input({ windows: [weekly(1, 4 * DAY)], attempts: refused }))
    expect(plan).toMatchObject({ trigger: "usage", due: false, earliestRedeemAt: NOW - 10 * 60_000 + RESET_RETRY_AFTER_REFUSAL_MS })
    expect(plan.lastAttempt?.outcome).toBe("not_applicable")
    expect(planSeatReset(input({ windows: [weekly(1, 4 * DAY)], attempts: refused, now: NOW + 25 * 60_000 })).due).toBe(true)
  })

  it("plans no retry the reset would not live to see", () => {
    const plan = planSeatReset(input({ credits: [credit("c-1", 15 * 60_000)], attempts: [attempt("c-1", "not_applicable", NOW - 60_000)] }))
    expect(plan).toMatchObject({ trigger: "none", due: false })
    expect(plan.reason).toContain("before another")
  })

  it("plans even with auto-redeem off, and reports the decision", () => {
    const key = resetCreditKey(SEAT, "c-1")
    const plan = planSeatReset(input({ windows: [weekly(1, 4 * DAY)], settings: { ...SETTINGS, enabled: false }, decisions: { [key]: "approve" } }))
    expect(plan).toMatchObject({ trigger: "usage", due: true, decision: "approved" })
  })

  it("says why there is nothing to plan", () => {
    expect(planSeatReset(input({ credits: null }))).toMatchObject({ trigger: "none", next: null, reason: "ChatGPT did not list this seat's resets." })
    expect(planSeatReset(input({ credits: [] }))).toMatchObject({ trigger: "none", reason: "This seat has no banked reset." })
  })

  it("says whether ChatGPT listed the seat's resets, so an unread list is not none left", () => {
    expect(planSeatReset(input({ credits: null }))).toMatchObject({ listed: false, available: 0, next: null })
    expect(planSeatReset(input({ credits: [] }))).toMatchObject({ listed: true, available: 0, next: null })
    expect(planSeatReset(input())).toMatchObject({ listed: true, available: 1 })
  })
})

describe("a seat that renews before the reset's deadline", () => {
  const DEADLINE = NOW + 11 * DAY - 2 * HOUR
  const renewingBefore = (window: CodexUsageWindow, renewalWaitHours = SETTINGS.renewalWaitHours) =>
    planSeatReset(input({ windows: [window], credits: [credit("c-1", 11 * DAY)], settings: { ...SETTINGS, renewalWaitHours } }))

  it("redeems at once when it is spent and renews more than a day away", () => {
    // d-n-vk5-gpt on 2026-12-01: 100% used, renewing in about 6 days, its next reset expiring in about 11.
    expect(renewingBefore(weekly(1, 6 * DAY))).toMatchObject({ trigger: "usage", due: true, earliestRedeemAt: NOW, deadlineAt: DEADLINE })
  })

  it("waits for the deadline when it is spent and renews in 5 hours", () => {
    expect(renewingBefore(weekly(1, 5 * HOUR))).toMatchObject({ trigger: "deadline", due: false, earliestRedeemAt: DEADLINE })
  })

  it("plans the usage trigger at the projected run-out when it renews more than a day after it", () => {
    // Started 2 days ago and half used: at that pace it runs out in about 2 days, 3 days before it renews.
    const plan = renewingBefore(weekly(0.5, 5 * DAY))
    expect(plan).toMatchObject({ trigger: "usage", due: false, deadlineAt: DEADLINE })
    expect(plan.earliestRedeemAt).toBeGreaterThan(NOW + 1.9 * DAY)
    expect(plan.earliestRedeemAt).toBeLessThan(NOW + 2 * DAY)
  })

  it("waits for the deadline when it renews within a day of the projected run-out", () => {
    // Started 5.5 days ago and 90% used: it runs out in about 14 hours and renews 22 hours after that, 36 hours from now.
    expect(renewingBefore(weekly(0.9, 1.5 * DAY))).toMatchObject({ trigger: "deadline", due: false, earliestRedeemAt: DEADLINE })
  })

  it("waits as long as renewalWaitHours says, and only a renewal further away than that redeems", () => {
    expect(renewingBefore(weekly(1, 6 * DAY), 7 * 24)).toMatchObject({ trigger: "deadline", due: false })
    expect(renewingBefore(weekly(1, 24 * HOUR))).toMatchObject({ trigger: "deadline", due: false })
    expect(renewingBefore(weekly(1, 24 * HOUR + 60_000))).toMatchObject({ trigger: "usage", due: true })
  })

  it("still keeps a held seat and a refused reset as they were", () => {
    const spent = weekly(1, 6 * DAY)
    const held = planSeatReset(input({ windows: [spent], credits: [credit("c-1", 11 * DAY)], holds: { [SEAT]: NOW + 6 * DAY } }))
    expect(held).toMatchObject({ trigger: "none", due: false, heldUntil: NOW + 6 * DAY })
    const refused = planSeatReset(input({ windows: [spent], credits: [credit("c-1", 11 * DAY)], attempts: [attempt("c-1", "not_applicable", NOW - 10 * 60_000)] }))
    expect(refused).toMatchObject({ trigger: "usage", due: false, earliestRedeemAt: NOW - 10 * 60_000 + RESET_RETRY_AFTER_REFUSAL_MS })
  })
})

describe("a deadline redemption", () => {
  const lapsing = (window: CodexUsageWindow, over: Partial<SeatResetInput> = {}) =>
    planSeatReset(input({ windows: [window], credits: [credit("c-1", HOUR)], ...over }))

  it("leaves the reset to expire when it would give back less than it moves the renewal out", () => {
    // 30% used with 5 of the window's 7 days passed: redeeming now gives back 30% and renews 5 days later than it would.
    const plan = lapsing(weekly(0.3, 2 * DAY))
    expect(plan).toMatchObject({ trigger: "none", due: false, earliestRedeemAt: null, next: { creditKey: resetCreditKey(SEAT, "c-1") } })
    for (const value of ["give back 30%", "5 days later"]) expect(plan.reason).toContain(value)
    expect(lapsing(weekly(0.8, 2 * DAY))).toMatchObject({ trigger: "deadline", due: true })
  })

  it("plans none ahead of a deadline that would lose, naming the usage that would make it gain", () => {
    // A day into the window; at the deadline, a day from now, 2 of its 7 days will have passed.
    const ahead = (used: number) => planSeatReset(input({ windows: [weekly(used, 6 * DAY)], credits: [credit("c-1", DAY + 2 * HOUR)] }))
    const plan = ahead(0.1)
    expect(plan).toMatchObject({ trigger: "none", due: false, earliestRedeemAt: null })
    for (const value of ["2026-11-29T12:00Z", "give back 10%", "2 days later", "more than 29% used"]) expect(plan.reason).toContain(value)
    expect(ahead(0.3)).toMatchObject({ trigger: "deadline", due: false, earliestRedeemAt: NOW + DAY })
  })

  it("does not let an approval redeem a reset that would lose", () => {
    expect(lapsing(weekly(0.3, 2 * DAY), { decisions: { [resetCreditKey(SEAT, "c-1")]: "approve" } }))
      .toMatchObject({ trigger: "none", due: false, decision: "approved" })
  })

  it("does not redeem when it would give back exactly what it costs", () => {
    // Half the window used and half of it passed.
    expect(lapsing(weekly(0.5, 3.5 * DAY)).trigger).toBe("none")
    expect(lapsing(weekly(0.51, 3.5 * DAY))).toMatchObject({ trigger: "deadline", due: true })

    // Exactly 20% of the 604,800,000 ms window has passed at the deadline.
    const atDeadline = { credits: [credit("c-1", 2 * HOUR)] }
    expect(lapsing(weekly(21 / 100, 483_840_000), atDeadline)).toMatchObject({ trigger: "deadline", due: true, deadlineAt: NOW })
    expect(lapsing(weekly(20 / 100, 483_840_000), atDeadline)).toMatchObject({ trigger: "none", due: false })
  })

  it("redeems as before when it cannot be judged", () => {
    const due = { trigger: "deadline", due: true }
    expect(lapsing({ type: "7d", utilization: null, resetsAt: NOW + 2 * DAY, limitWindowSeconds: 604_800 })).toMatchObject(due)
    expect(lapsing({ type: "7d", utilization: 0.1, resetsAt: null, limitWindowSeconds: 604_800 })).toMatchObject(due)
    // A reading of a window that has renewed since says nothing about the window now.
    expect(lapsing(weekly(0.1, -HOUR))).toMatchObject(due)
    // Renewing before the deadline, the seat will be in a window nothing has been read from yet.
    expect(planSeatReset(input({ windows: [weekly(0.1, 2 * DAY)], credits: [credit("c-1", 4 * DAY)] })))
      .toMatchObject({ trigger: "deadline", due: false, earliestRedeemAt: NOW + 4 * DAY - 2 * HOUR })
  })
})

const LIST_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"
const CONSUME_URL = `${LIST_URL}/consume`
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
const TOKEN = `${part({ alg: "none" })}.${part({
  exp: Math.floor(NOW / 1000) + 3600,
  "https://api.openai.com/auth": { chatgpt_account_id: "workspace-1", chatgpt_account_user_id: SEAT, chatgpt_user_id: "user-1" },
})}.sig`

/** A chatgpt.com whose consume does what `consume` says; usage follows `used` (percent). */
function chatgpt(consume: () => { status: number; body: unknown; spend: boolean; clear: boolean }, used = 100, limited = true) {
  let credits = [{ id: "c-1", status: "available", expires_at: new Date(NOW + 2 * DAY).toISOString() }]
  let percent = used
  const keys: string[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url === LIST_URL) return Response.json({ available_count: credits.length, credits })
    if (url === USAGE_URL) {
      return Response.json({
        user_id: "user-1", account_id: "workspace-1",
        rate_limit: { limit_reached: limited && percent >= 100, primary_window: { used_percent: percent, limit_window_seconds: 604_800, reset_at: Math.floor((NOW + 4 * DAY) / 1000) } },
        rate_limit_reset_credits: { available_count: credits.length, applicable_available_count: limited && percent >= 100 ? credits.length : 0 },
      })
    }
    if (url === CONSUME_URL) {
      keys.push((JSON.parse(String(init?.body)) as { redeem_request_id: string }).redeem_request_id)
      const answer = consume()
      if (answer.spend) credits = []
      if (answer.clear) percent = 0
      return Response.json(answer.body, { status: answer.status })
    }
    return new Response("{}", { status: 404 })
  }) as typeof fetch
  return { fetchImpl, keys }
}

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "chatgpt-reset-policy-")) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

let ledgers = 0
function redeemer(fetchImpl: typeof fetch, now: () => number) {
  return createResetRedeemer({
    source: { credentials: async seat => ({ ok: true, account: { accountUserId: seat, accountId: "workspace-1", accessToken: TOKEN } }) },
    ledgerPath: join(dir, `ledger-${++ledgers}.json`), canRedeem: () => true, fetchImpl, now,
  })
}

describe("redeemer outcomes", () => {
  it("records a refusal ChatGPT counted no reset applicable for as not_applicable, and retries it with a key of its own", async () => {
    let clock = NOW
    const fake = chatgpt(() => ({ status: 409, body: { code: "not_applicable" }, spend: false, clear: false }), 100, false)
    const target = redeemer(fake.fetchImpl, () => clock)
    expect(await target.redeem(SEAT, "usage")).toMatchObject({ kind: "failed", outcome: "not_applicable", indeterminate: false })
    expect(await target.redeem(SEAT, "usage")).toEqual({ kind: "no_credit", available: 1 })
    clock += RESET_RETRY_AFTER_REFUSAL_MS
    expect(await target.redeem(SEAT, "usage")).toMatchObject({ outcome: "not_applicable" })
    expect(fake.keys).toEqual([redeemRequestId("c-1"), redeemRequestId("c-1#1")])
  })

  it("calls a reset that went but cleared nothing spent_without_reset", async () => {
    const fake = chatgpt(() => ({ status: 200, body: { code: "ok", windows_reset: [] }, spend: true, clear: false }))
    const result = await redeemer(fake.fetchImpl, () => NOW).redeem(SEAT, "usage")
    expect(result).toMatchObject({ kind: "failed", outcome: "spent_without_reset", indeterminate: false })
    expect((result as { error: string }).error).toContain("100% before and 100% after")
  })

  it("redeems one that clears the window", async () => {
    const fake = chatgpt(() => ({ status: 200, body: { code: "ok", windows_reset: ["primary"] }, spend: true, clear: true }))
    expect(await redeemer(fake.fetchImpl, () => NOW).redeem(SEAT, "usage")).toMatchObject({ kind: "redeemed", remaining: 0 })
  })

  it("skips a deadline redemption its fresh read shows would lose, and sends a person's", async () => {
    const clears = () => ({ status: 200, body: { code: "ok", windows_reset: ["primary"] }, spend: true, clear: true })
    // The fake's window renews in 4 of its 7 days, so 43% of it has passed.
    const losing = chatgpt(clears, 20)
    const target = redeemer(losing.fetchImpl, () => NOW)
    const skipped = await target.redeem(SEAT, "deadline")
    expect(skipped).toMatchObject({ kind: "superseded" })
    expect((skipped as { reason: string }).reason).toContain("7d window is 20% used with 43% of it passed")
    expect(losing.keys).toEqual([])
    expect(await target.redeem(SEAT, "manual")).toMatchObject({ kind: "redeemed" })
    expect(await redeemer(chatgpt(clears, 60).fetchImpl, () => NOW).redeem(SEAT, "deadline")).toMatchObject({ kind: "redeemed" })
  })
})

describe("the reset scheduler", () => {
  function scheduler(fake: ReturnType<typeof chatgpt>, options: { enabled?: boolean; used?: number; expiresIn?: number; now?: () => number } = {}) {
    const now = options.now ?? (() => NOW)
    const events: ResetEvent[] = []
    const redeemed: string[] = []
    const target = redeemer(fake.fetchImpl, now)
    const sched = createResetScheduler({
      redeemer: target,
      readings: () => [{ seat: SEAT, windows: [weekly((options.used ?? 100) / 100, 4 * DAY)], credits: [credit("c-1", options.expiresIn ?? 2 * DAY)], applicable: 0 }],
      settings: () => ({ ...SETTINGS, enabled: options.enabled ?? true }),
      emit: event => events.push(event),
      redeemed: async seat => { redeemed.push(seat) },
      now,
    })
    return { sched, events, redeemed, target }
  }

  it("announces the plan once, redeems what is due, and lifts the seat", async () => {
    const fake = chatgpt(() => ({ status: 200, body: { code: "ok", windows_reset: ["primary"] }, spend: true, clear: true }))
    const { sched, events, redeemed } = scheduler(fake)
    await sched.tick()
    expect(events.map(e => [e.kind, e.trigger, e.outcome])).toEqual([["reset_planned", "usage", null], ["reset_redeemed", "usage", "redeemed"]])
    expect(redeemed).toEqual([SEAT])
  })

  it("only plans while auto-redeem is off, and does not repeat an unchanged plan", async () => {
    const fake = chatgpt(() => { throw new Error("must not consume") })
    const { sched, events } = scheduler(fake, { enabled: false })
    await sched.tick()
    await sched.tick()
    expect(events.map(e => e.kind)).toEqual(["reset_planned"])
    expect(fake.keys).toEqual([])
  })

  it("keeps quiet about a not_applicable refusal before the last chance, and reports it at the deadline", async () => {
    const quiet = scheduler(chatgpt(() => ({ status: 409, body: {}, spend: false, clear: false }), 100, false))
    await quiet.sched.tick()
    expect(quiet.events.map(e => e.kind)).toEqual(["reset_planned"])

    const last = scheduler(chatgpt(() => ({ status: 409, body: {}, spend: false, clear: false }), 100, false), { used: 60, expiresIn: 20 * 60_000 })
    await last.sched.tick()
    expect(last.events.map(e => [e.kind, e.trigger, e.outcome])).toEqual([["reset_planned", "deadline", null], ["reset_redeem_failed", "deadline", "not_applicable"]])
  })

  it("sends no deadline redemption that would lose", async () => {
    const fake = chatgpt(() => { throw new Error("must not consume") })
    const { sched, events } = scheduler(fake, { used: 20, expiresIn: 20 * 60_000 })
    await sched.tick()
    expect(events).toEqual([])
    expect(fake.keys).toEqual([])
  })

  it("reports a reset spent without clearing anything as a failure", async () => {
    const { sched, events } = scheduler(chatgpt(() => ({ status: 200, body: { windows_reset: [] }, spend: true, clear: false })))
    await sched.tick()
    expect(events.at(-1)).toMatchObject({ kind: "reset_redeem_failed", outcome: "spent_without_reset" })
  })
})

/**
 * Two instances owning the same accounts (desktop's and m4max's Meridian,
 * 2026-11-28), each with its own ledger, against one chatgpt.com that spends a
 * credit once per idempotency key, as the backend does.
 */
function sharedChatGpt(ids: Array<{ id: string; expiresIn: number }>) {
  let credits = ids.map(c => ({ id: c.id, status: "available", expires_at: new Date(NOW + c.expiresIn).toISOString() }))
  let used = 100
  let resetAt = NOW + 4 * DAY
  let clock = NOW
  const answered = new Map<string, unknown>()
  const spent: string[] = []
  const keys: string[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url === LIST_URL) return Response.json({ available_count: credits.length, credits })
    if (url === USAGE_URL) {
      return Response.json({
        user_id: "user-1", account_id: "workspace-1",
        rate_limit: { limit_reached: used >= 100, primary_window: { used_percent: used, limit_window_seconds: 604_800, reset_at: Math.floor(resetAt / 1000) } },
        rate_limit_reset_credits: { available_count: credits.length, applicable_available_count: used >= 100 ? credits.length : 0 },
      })
    }
    if (url === CONSUME_URL) {
      const body = JSON.parse(String(init?.body)) as { credit_id: string; redeem_request_id: string }
      keys.push(body.redeem_request_id)
      const seen = answered.get(body.redeem_request_id)
      if (seen) return Response.json(seen)
      if (used < 100) return Response.json({ code: "not_applicable" }, { status: 409 })
      credits = credits.filter(c => c.id !== body.credit_id)
      spent.push(body.credit_id)
      used = 0
      resetAt = clock + 7 * DAY
      const answer = { code: "ok", windows_reset: ["primary"] }
      answered.set(body.redeem_request_id, answer)
      return Response.json(answer)
    }
    return new Response("{}", { status: 404 })
  }) as typeof fetch
  return { fetchImpl, spent, keys, tick: (ms: number) => { clock += ms } }
}

describe("two instances owning one seat", () => {
  it("a stale-plan instance does not redeem after the other did", async () => {
    const provider = sharedChatGpt([{ id: "c-a", expiresIn: 2 * DAY }, { id: "c-b", expiresIn: 3 * DAY }])
    const desktop = redeemer(provider.fetchImpl, () => NOW)
    const m4max = redeemer(provider.fetchImpl, () => NOW + 60_000)
    expect(await desktop.redeem(SEAT, "usage", { nearEmptyPoints: 0.5 })).toMatchObject({ kind: "redeemed" })
    // m4max's plan still says the seat is at 100%; the fresh read says it was just reset.
    const stale = await m4max.redeem(SEAT, "usage", { nearEmptyPoints: 0.5 })
    expect(stale).toMatchObject({ kind: "superseded" })
    expect((stale as { reason: string }).reason).toContain("just reset")
    expect(m4max.attempts().map(a => a.outcome)).toEqual(["superseded"])
    // At the deadline too: a window started minutes ago is not redeemed again.
    expect(await redeemer(provider.fetchImpl, () => NOW + 120_000).redeem(SEAT, "deadline")).toMatchObject({ kind: "superseded" })
    expect(provider.spent).toEqual(["c-a"])
    expect(provider.keys).toHaveLength(1)
  })

  it("two instances redeeming at once name the same credit and key, so one credit is spent", async () => {
    const provider = sharedChatGpt([{ id: "c-z", expiresIn: 2 * DAY }, { id: "c-y", expiresIn: 2 * DAY }, { id: "c-late", expiresIn: 5 * DAY }])
    const desktop = redeemer(provider.fetchImpl, () => NOW)
    const m4max = redeemer(provider.fetchImpl, () => NOW)
    const results = await Promise.all([desktop.redeem(SEAT, "usage", { nearEmptyPoints: 0.5 }), m4max.redeem(SEAT, "usage", { nearEmptyPoints: 0.5 })])
    expect(results.map(r => r.kind)).toEqual(["redeemed", "redeemed"])
    // Soonest expiry first, ties by id: both chose c-y.
    expect(provider.spent).toEqual(["c-y"])
    expect(new Set(provider.keys)).toEqual(new Set([redeemRequestId("c-y")]))
  })

  it("a usage redemption whose seat is no longer near empty is skipped, and a manual one is not", async () => {
    const provider = sharedChatGpt([{ id: "c-a", expiresIn: 2 * DAY }, { id: "c-b", expiresIn: 3 * DAY }])
    await redeemer(provider.fetchImpl, () => NOW).redeem(SEAT, "manual")
    // Half an hour later the window is no longer \"just reset\", only no longer near empty.
    const later = redeemer(provider.fetchImpl, () => NOW + HOUR / 2)
    const skipped = await later.redeem(SEAT, "usage", { nearEmptyPoints: 0.5 })
    expect(skipped).toMatchObject({ kind: "superseded" })
    expect((skipped as { reason: string }).reason).toContain("0% used now, no longer near empty")
    expect(provider.keys).toHaveLength(1)
    // A person's redeem is sent regardless; ChatGPT decides.
    expect(await redeemer(provider.fetchImpl, () => NOW + HOUR / 2).redeem(SEAT, "manual")).toMatchObject({ kind: "failed", outcome: "not_applicable" })
    expect(provider.keys).toHaveLength(2)
    expect(provider.spent).toEqual(["c-a"])
  })
})

describe("\"don't redeem\" holds the seat", () => {
  it("plans nothing on a held seat until the hold ends, then plans its soonest reset", () => {
    const held = planSeatReset(input({ windows: [weekly(1, 4 * DAY)], credits: [credit("c-1", 2 * DAY), credit("c-2", 3 * DAY)],
      decisions: { [resetCreditKey(SEAT, "c-1")]: "prevent" }, holds: { [SEAT]: NOW + 4 * DAY } }))
    expect(held).toMatchObject({ trigger: "none", due: false, heldUntil: NOW + 4 * DAY, next: { creditKey: resetCreditKey(SEAT, "c-2") } })
    expect(held.reason).toContain("You said not to redeem")
    expect(planSeatReset(input({ windows: [weekly(1, 4 * DAY)], credits: [credit("c-2", 3 * DAY)], holds: { [SEAT]: NOW - 1 } }))).toMatchObject({ trigger: "usage", due: true, heldUntil: null })
  })

  it("the redeemer skips every credit of a held seat by itself, and a person's redeem still goes", async () => {
    const provider = sharedChatGpt([{ id: "c-1", expiresIn: 2 * DAY }, { id: "c-2", expiresIn: 3 * DAY }])
    const target = redeemer(provider.fetchImpl, () => NOW)
    target.decide(resetCreditKey(SEAT, "c-1"), "prevent", NOW + 2 * DAY, { seat: SEAT, until: NOW + 4 * DAY })
    expect(target.holds()).toEqual({ [SEAT]: NOW + 4 * DAY })
    expect(await target.redeem(SEAT, "usage", { nearEmptyPoints: 0.5 })).toMatchObject({ kind: "superseded" })
    expect(provider.keys).toEqual([])
    expect(await target.redeem(SEAT, "manual")).toMatchObject({ kind: "redeemed" })
    expect(provider.spent).toEqual(["c-1"])
    // Approving lifts the hold.
    target.decide(resetCreditKey(SEAT, "c-1"), "approve", NOW + 2 * DAY)
    expect(target.holds()).toEqual({})
  })
})
