import { describe, expect, it } from "bun:test"
import { routeAvailability, chatGptRouteEvidence, claudeReturnEvidence, claudeReturnUsage, type RouteUnavailableReason } from "../proxy/routeAvailability"
import type { CodexUsageWindow } from "../proxy/codex/types"

const NOW = 1_800_000_000_000
const usage = { fetchedAt: NOW - 1_000, stale: false, error: null, failure: null }
const windows: CodexUsageWindow[] = [
  { type: "5h", utilization: 0.25, resetsAt: NOW + 3_600_000, limitWindowSeconds: 18_000 },
  { type: "7d", utilization: 0.75, resetsAt: NOW + 86_400_000, limitWindowSeconds: 604_800 },
]
const request = { provider: "chatgpt", model: "gpt-6.2-sol", variant: "xhigh" }
const live = { ...usage, windows }

describe("exact ChatGPT work-route availability", () => {
  it("returns the limiting observed plan allotment and its observation time", () => {
    const response = routeAvailability(request, [live], NOW)

    expect(response).toEqual({ ...request, version: 1, available: true, routable_allotment: 0.25, observed_at: NOW - 1_000 })
  })

  it.each([
    ["stale", { ...live, stale: true }, "usage_stale"],
    ["expired", { ...live, fetchedAt: NOW - 30_001 }, "usage_stale"],
    ["from the future", { ...live, fetchedAt: NOW + 1 }, "usage_stale"],
    ["unknown", { ...live, windows: [{ ...windows[0]!, utilization: null }] }, "usage_unconfirmed"],
    ["exhausted", { ...live, windows: [{ ...windows[0]!, utilization: 1 }] }, "no_room"],
  ] as const)("does not claim %s plan allotment", (_name, entry, reason) => {
    const response = routeAvailability(request, [entry], NOW)

    expect(response).toEqual({ ...request, version: 1, available: false, routable_allotment: 0, observed_at: null, reason })
  })

  it("gives the reason of the account nearest to a yes, and none beside a yes", () => {
    const spent = { ...live, windows: [{ ...windows[0]!, utilization: 1 }] }

    expect(routeAvailability(request, ["account_excluded", spent, "usage_unread", "model_not_offered"], NOW)).toHaveProperty("reason", "usage_unread")
    expect(routeAvailability(request, [spent, "account_excluded"], NOW)).toHaveProperty("reason", "no_room")
    expect(routeAvailability(request, [], NOW)).toHaveProperty("reason", "no_account")
    expect(routeAvailability(request, ["usage_unread", live], NOW)).not.toHaveProperty("reason")
  })

  it("names the newest observation among accounts with as much room", () => {
    expect(routeAvailability(request, [{ ...live, fetchedAt: NOW - 25_000 }, live, { ...live, fetchedAt: NOW - 9_000 }], NOW).observed_at).toBe(NOW - 1_000)
  })
})

describe("a ChatGPT seat's evidence", () => {
  const usage = { fetchedAt: NOW - 4 * 60_000, identityConfirmed: true, windows, planType: "pro", email: null, resetCredits: null, credits: null }
  const judge = (input: Partial<Parameters<typeof chatGptRouteEvidence>[0]>) => chatGptRouteEvidence({
    now: NOW, reading: { usage, failed: false }, stated: undefined, answeredAt: NOW - 5_000, refusedAt: undefined, ...input })

  it("stands on an answer of the last 30 seconds over a reading up to five minutes old, even past a failed read", () => {
    expect(judge({})).toEqual({ fetchedAt: NOW - 5_000, windows })
    expect(judge({ reading: { usage, failed: true } })).toEqual({ fetchedAt: NOW - 5_000, windows })
  })

  it("takes the windows a later response stated over the reading's", () => {
    const later = { ...windows[1]!, utilization: 0.9 }

    expect(judge({ stated: { at: NOW - 6_000, windows: [later] } })).toEqual({ fetchedAt: NOW - 5_000, windows: [windows[0]!, later] })
    expect(judge({ stated: { at: usage.fetchedAt - 1, windows: [later] } })).toEqual({ fetchedAt: NOW - 5_000, windows })
  })

  it.each<[RouteUnavailableReason, Parameters<typeof judge>[0]]>([
    ["usage_unread", { reading: undefined }],
    ["usage_read_failed", { reading: { usage: null, failed: true } }],
    ["usage_read_failed", { reading: { usage: { ...usage, fetchedAt: NOW - 1_000 }, failed: true }, answeredAt: undefined }],
    ["usage_unconfirmed", { reading: { usage: { ...usage, identityConfirmed: false }, failed: false } }],
    ["usage_stale", { answeredAt: NOW - 30_001 }],
    ["usage_stale", { reading: { usage: { ...usage, fetchedAt: NOW - 5 * 60_000 - 1 }, failed: false } }],
    ["refused_since_reading", { refusedAt: usage.fetchedAt + 1 }],
  ])("is %s without that", (reason, input) => {
    expect(judge(input)).toBe(reason)
  })
})

describe("exact Claude Opus return availability", () => {
  const claude = { provider: "claude", model: "claude-opus-5-5", variant: "high" }
  const plan = [
    { type: "five_hour", utilization: 0.25, resetsAt: NOW + 3_600_000 },
    { type: "seven_day", utilization: 0.5, resetsAt: NOW + 86_400_000 },
    { type: "seven_day_opus", utilization: 0.75, resetsAt: NOW + 86_400_000 },
    { type: "seven_day_sonnet", utilization: 1, resetsAt: NOW + 86_400_000 },
  ]
  const snapshot = { fetchedAt: NOW - 1_000, windows: plan, extraUsage: null, bankedResets: null }
  it("uses the tightest governing window, not another model's spent window", () => {
    const usage = claudeReturnUsage(claude.model, snapshot, [])

    expect(routeAvailability(claude, usage ? [usage] : [], NOW)).toEqual({
      ...claude, version: 1, available: true, routable_allotment: 0.25, observed_at: NOW - 1_000,
    })
  })

  it("does not return on missing account-wide quota or a newer Opus refusal", () => {
    const missing = claudeReturnUsage(claude.model, { ...snapshot, windows: plan.slice(2) }, [])
    const refused = claudeReturnUsage(claude.model, snapshot, [{
      status: "rejected", rateLimitType: "seven_day_opus", observedAt: NOW - 10, resetsAt: NOW + 86_400_000,
    }])

    expect([missing, refused]).toEqual([undefined, undefined])
  })

  const weekly = plan.slice(1)
  it("governs an account without a five-hour limit by its weekly windows", () => {
    const usage = claudeReturnUsage(claude.model, { ...snapshot, windows: weekly }, [])

    expect(routeAvailability(claude, usage ? [usage] : [], NOW)).toEqual({
      ...claude, version: 1, available: true, routable_allotment: 0.25, observed_at: NOW - 1_000,
    })
  })

  it("still needs the weekly window, and a five-hour window it could not read", () => {
    const noWeek = claudeReturnUsage(claude.model, { ...snapshot, windows: [plan[0]!, ...plan.slice(2)] }, [])
    const unreadable = claudeReturnUsage(claude.model, { ...snapshot, windows: weekly, unreadableWindowTypes: ["five_hour"] }, [])

    expect([noWeek, unreadable]).toEqual([undefined, undefined])
  })

  it("keeps an account that answered since its reading, as a normal allowed event says", () => {
    // What Claude Code emits for an ordinary admitted request: no utilization.
    const allowed = { status: "allowed" as const, rateLimitType: "seven_day" as const, resetsAt: NOW + 86_400_000,
      isUsingOverage: false, observedAt: NOW - 10 }
    const warned = { ...allowed, status: "allowed_warning" as const }
    const usage = claudeReturnUsage(claude.model, snapshot, [allowed])

    expect(usage && routeAvailability(claude, [usage], NOW).routable_allotment).toBe(0.25)
    expect(claudeReturnUsage(claude.model, snapshot, [warned])).toBeUndefined()
  })

  it("does not offer an account whose model runs on Extra Usage since its reading", () => {
    const paid = (rateLimitType: "seven_day_opus" | "seven_day_sonnet") => claudeReturnUsage(claude.model, snapshot,
      [{ status: "allowed" as const, rateLimitType, resetsAt: NOW + 86_400_000, isUsingOverage: true, observedAt: NOW - 10 }])

    expect(paid("seven_day_opus")).toBeUndefined()
    expect(paid("seven_day_sonnet")).toBeDefined()
  })

  describe("an account that has just answered", () => {
    const reading = { ...snapshot, fetchedAt: NOW - 4 * 60_000 }
    const answered = (input: Partial<Parameters<typeof claudeReturnEvidence>[1]>) =>
      routeAvailability(claude, [claudeReturnEvidence(claude.model, {
        now: NOW, reading, readingFailed: true, answeredAt: NOW - 5_000, refusedAt: undefined, sdk: [], ...input,
      })], NOW)
    const unavailable = { ...claude, version: 1, available: false, routable_allotment: 0, observed_at: null }

    it("counts on a reading up to five minutes old, observed when it answered", () => {
      expect(answered({})).toEqual({ ...claude, version: 1, available: true, routable_allotment: 0.25, observed_at: NOW - 5_000 })
      expect(answered({ reading: { ...reading, fetchedAt: NOW - 5 * 60_000 } }).available).toBe(true)
    })

    it.each<[string, Parameters<typeof answered>[0], RouteUnavailableReason]>([
      ["an answer older than 30 seconds", { answeredAt: NOW - 30_001 }, "usage_read_failed"],
      ["an answer from the future", { answeredAt: NOW + 1 }, "usage_read_failed"],
      ["no answer", { answeredAt: undefined }, "usage_read_failed"],
      ["a reading older than five minutes", { reading: { ...reading, fetchedAt: NOW - 5 * 60_000 - 1 } }, "usage_read_failed"],
      ["a refusal since the reading", { refusedAt: reading.fetchedAt + 1 }, "refused_since_reading"],
      ["a refusal since a clean, fresh reading", { reading: { ...reading, fetchedAt: NOW - 20_000 }, readingFailed: false,
        answeredAt: undefined, refusedAt: NOW - 10_000 }, "refused_since_reading"],
      ["a rejected SDK event since the reading", { sdk: [{ status: "rejected" as const, rateLimitType: "seven_day" as const,
        resetsAt: NOW + 86_400_000, observedAt: reading.fetchedAt + 1 }] }, "usage_unconfirmed"],
      ["a spent window", { reading: { ...reading, windows: [plan[0]!, { ...plan[1]!, utilization: 1 }] } }, "no_room"],
    ])("does not count on %s", (_name, input, reason) => {
      expect(answered(input)).toEqual({ ...unavailable, reason })
    })

    it.each([[30_000, 60_000], [180_000, 210_000]])("uses a %i ms cache for Claude proof through %i ms without extending ChatGPT", (ttl, maxAge) => {
      const key = "MERIDIAN_USAGE_CACHE_TTL_MS"
      const previous = process.env[key]
      process.env[key] = String(ttl)
      try {
        const readingAt = NOW - maxAge
        const idle = { answeredAt: undefined, readingFailed: false, reading: { ...reading, fetchedAt: readingAt } }
        expect(answered(idle).observed_at).toBe(readingAt)
        expect(answered({ ...idle, reading: { ...reading, fetchedAt: readingAt - 1 } })).toEqual({ ...unavailable, reason: "usage_stale" })
        expect(answered({ ...idle, refusedAt: readingAt })).toEqual({ ...unavailable, reason: "refused_since_reading" })
        expect(answered({ ...idle, readingFailed: true })).toEqual({ ...unavailable, reason: "usage_read_failed" })
        expect(routeAvailability(request, [{ ...live, fetchedAt: NOW - 30_000 }], NOW).available).toBe(true)
        expect(routeAvailability(request, [{ ...live, fetchedAt: NOW - 30_001 }], NOW).available).toBe(false)
      } finally {
        if (previous === undefined) delete process.env[key]
        else process.env[key] = previous
      }
    })

    describe("beside accounts read minutes ago", () => {
      const roomy = [plan[0]!, plan[1]!].map(window => ({ ...window, utilization: 0.1 }))
      const read = (secondsAgo: number, windows = roomy) => ({ fetchedAt: NOW - secondsAgo * 1_000, windows, proofMaxAgeMs: 210_000, validUntil: NOW + 120_000 })
      const justAnswered = { ...read(8, [plan[0]!, plan[1]!]), proofMaxAgeMs: 30_000 }
      const tiered = { ...claude, loaner_tier: "prioritized" as const }

      it.each([[claude], [tiered]])("is named before one with more room, whatever their order (%o)", (query) => {
        for (const accounts of [[read(120), justAnswered], [justAnswered, read(120)]]) {
          expect(routeAvailability(query, accounts, NOW)).toMatchObject({ available: true, routable_allotment: 0.5, observed_at: NOW - 8_000 })
        }
      })

      it("counts as recent for 30 seconds, and among recent ones the most room decides", () => {
        expect(routeAvailability(claude, [justAnswered, read(30)], NOW)).toMatchObject({ routable_allotment: 0.9, observed_at: NOW - 30_000 })
        expect(routeAvailability(claude, [justAnswered, read(31)], NOW)).toMatchObject({ routable_allotment: 0.5, observed_at: NOW - 8_000 })
      })

      it("leaves the answer to the most room when none is recent", () => {
        expect(routeAvailability(claude, [read(60, [plan[0]!, plan[1]!]), read(120)], NOW)).toEqual({
          ...claude, version: 1, available: true, routable_allotment: 0.9, observed_at: NOW - 120_000 })
      })

      it("bounds a tier's proof to 30 seconds after the observation", () => {
        const none = { available: false, routable_allotment: 0, observed_at: null, valid_until: null, reason: "usage_stale" }

        expect(routeAvailability(tiered, [read(20)], NOW)).toMatchObject({ available: true, valid_until: NOW + 10_000 })
        expect(routeAvailability(tiered, [{ ...read(20), validUntil: NOW + 4_000 }], NOW)).toMatchObject({ valid_until: NOW + 4_000 })
        expect(routeAvailability(tiered, [read(31), { ...read(5), windows: [{ ...plan[0]!, utilization: 1 }] }], NOW)).toMatchObject(none)
      })
    })

    it("reports the newer of a clean reading and an answer", () => {
      expect(answered({ readingFailed: false, reading: { ...reading, fetchedAt: NOW - 2_000 } }).observed_at).toBe(NOW - 2_000)
      expect(answered({ readingFailed: false, reading: { ...reading, fetchedAt: NOW - 9_000 } }).observed_at).toBe(NOW - 5_000)
    })
  })
})
