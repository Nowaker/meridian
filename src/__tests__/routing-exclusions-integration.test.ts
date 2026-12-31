import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assistantMessage, withMockSdkSessionId } from "./helpers"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { installModelsMock } from "./modelsMock"
import { decidedByNote, refusalOrigin } from "../proxy/refusalOrigin"
import { clearOAuthUsageForProfile, fetchOAuthUsage } from "../proxy/oauthUsage"
import { rateLimitStore } from "../proxy/rateLimitStore"

type QueryCall = {
  readonly oauthToken?: string
  readonly model?: string
  readonly resume?: string
  readonly promptTexts: string[]
}

let queryCalls: QueryCall[] = []
let beforeSdkResult: (() => void) | undefined

installSdkMock(() => ({
  query: (params: { prompt: string | AsyncIterable<unknown>; options?: { env?: Record<string, string>; model?: string; resume?: string } }) => {
    const call: QueryCall = {
      oauthToken: params.options?.env?.CLAUDE_CODE_OAUTH_TOKEN,
      model: params.options?.model,
      resume: params.options?.resume,
      promptTexts: [],
    }
    queryCalls.push(call)
    return (async function* () {
      if (typeof params.prompt === "string") {
        call.promptTexts.push(params.prompt)
      } else {
        for await (const message of params.prompt) {
          if (message && typeof message === "object" && "message" in message) {
            const envelope = message.message
            if (envelope && typeof envelope === "object" && "content" in envelope) {
              if (typeof envelope.content === "string") call.promptTexts.push(envelope.content)
            }
          }
        }
      }
      beforeSdkResult?.()
      yield withMockSdkSessionId(assistantMessage([{ type: "text", text: "ok" }]), params.options)
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "routing-exclusions-integration.test.ts")

installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_context: unknown, run: () => unknown) => run(),
}))

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

// Through the shared models dispatcher: a mock.module of ../proxy/models here
// would replace it for every later file in the run. The auth probe must not
// reach the host.
installModelsMock(() => ({
  getClaudeAuthStatusAsync: async () => ({ loggedIn: true, subscriptionType: "max" }),
}))

const designDir = mkdtempSync(join(tmpdir(), "meridian-routing-exclusions-"))
const savedDesignTokenPath = process.env.MERIDIAN_DESIGN_TOKEN_PATH
process.env.MERIDIAN_DESIGN_TOKEN_PATH = join(designDir, "missing-token.json")

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const {
  enableDiskProfileDiscovery,
  getActiveProfileId,
  invalidateDiskProfileCache,
  resetActiveProfile,
  resetDiskProfileDiscovery,
  setActiveProfile,
} = await import("../proxy/profiles")
const { resetFollowActive, setFollowStateForTesting } = await import("../proxy/followActive")
const { setSetting } = await import("../settings")

const PROFILES: Array<{ readonly id: string; readonly type: "oauth-token"; readonly oauthToken: string }> = [
  { id: "work", type: "oauth-token", oauthToken: "token-work" },
  { id: "personal", type: "oauth-token", oauthToken: "token-personal" },
]

const RENAMED_PROFILES = [
  { id: "employer", aliases: ["work"], type: "oauth-token" as const, oauthToken: "token-work" },
  { id: "personal", type: "oauth-token" as const, oauthToken: "token-personal" },
]

type TestApp = ReturnType<typeof createProxyServer>["app"]
/** What a refusal from an unbound test server (port 0) names as deciding it. */
const DECIDED_BY = refusalOrigin(0)
const WORK_EXCLUDED = `Profile "work" is excluded from work routing ${decidedByNote(DECIDED_BY)}`

function createTestApp(): TestApp {
  return createProxyServer({ port: 0, host: "127.0.0.1", profiles: PROFILES, defaultProfile: "work" }).app
}

function createRenamedTestApp(): TestApp {
  return createProxyServer({ port: 0, host: "127.0.0.1", profiles: RENAMED_PROFILES, defaultProfile: "work" }).app
}

function anthropicRequest(path = "/v1/messages", profile?: string, model = "claude-sonnet-4-6"): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(profile ? { "x-meridian-profile": profile } : {}) },
    body: JSON.stringify({ model, max_tokens: 32, stream: false, messages: [{ role: "user", content: "work" }] }),
  })
}

describe("exact loaner tier HTTP routing", () => {
  const path = "/loaner-tiers/v1/v1/messages"
  const exact = (tier: string, url = path, model?: string) => {
    const request = anthropicRequest(url, undefined, model)
    request.headers.set("x-meridian-loaner-tier", tier)
    return request
  }
  const update = (app: TestApp, body: object) => app.fetch(new Request("http://localhost/settings/api/routing", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }))
  function envelope() {
    const observedAt = Date.now()
    return { version: 1, pools: { anthropic: { observedAt, validUntil: observedAt + 120_000,
      profiles: ["work", "personal"], prioritized: [], unrestricted: ["work"] } } }
  }

  it("selects the exact positive tier while plain work retains the managed exclusion", async () => {
    const app = createTestApp()
    const tierState = envelope()
    expect((await update(app, {
      routingManagedExcludedProfiles: ["work"],
      routingLoanerTiers: { version: 1, pools: { anthropic: { ...tierState.pools.anthropic, relievedBaselineLoanerIds: ["work"] } } },
    })).status).toBe(200)

    expect((await app.fetch(exact("prioritized"))).status).toBe(503)
    expect((await app.fetch(exact("unrestricted"))).status).toBe(200)
    expect((await app.fetch(anthropicRequest())).status).toBe(200)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-work", "token-personal"])
  })

  it("reports tier_empty only while the requested Claude tier has a current empty projection", async () => {
    const app = createTestApp()
    const tierState = envelope()
    const clock = spyOn(Date, "now").mockReturnValue(tierState.pools.anthropic.observedAt)
    const probe = async (marker: string | null = null) => {
      const response = await app.fetch(exact("prioritized"))
      expect(response.status).toBe(503)
      expect(response.headers.get("x-meridian-loaner-tier-refusal")).toBe(marker)
      return response.json()
    }
    const generic = { type: "error", error: { type: "overloaded_error", code: "loaner_tier_unavailable",
      message: "No currently eligible profile in the requested loaner tier",
      recovery: { kind: "wait", retry_at: null, reason: "loaner_tier" } } }
    try {
      expect(await probe()).toEqual(generic)
      expect((await update(app, { routingLoanerTiers: tierState })).status).toBe(200)
      expect(await probe("tier_empty")).toEqual({ ...generic, error: { ...generic.error, reason: "tier_empty" } })
      const translated = await app.fetch(new Request("http://localhost/loaner-tiers/v1/v1/responses", {
        method: "POST", headers: { "content-type": "application/json", "x-meridian-loaner-tier": "prioritized" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", input: "work", stream: false }),
      }))
      expect(translated.status).toBe(503)
      expect(translated.headers.get("x-meridian-loaner-tier-refusal")).toBe("tier_empty")
      expect(await translated.json()).toEqual({ error: { ...generic.error, reason: "tier_empty" } })
      clock.mockReturnValue(tierState.pools.anthropic.validUntil)
      expect(await probe()).toEqual(generic)
      expect(queryCalls).toEqual([])
    } finally {
      clock.mockRestore()
    }
  })

  it("refuses a missing snapshot and rejects a tier header on a plain URL without dispatch", async () => {
    const app = createTestApp()

    expect((await app.fetch(exact("unrestricted"))).status).toBe(503)
    expect((await app.fetch(exact("unrestricted", "/v1/messages"))).status).toBe(400)
    expect((await app.fetch(exact("UNRESTRICTED"))).status).toBe(400)
    expect(queryCalls).toEqual([])
  })

  it("rejects a partial roster without applying the accompanying legacy write", async () => {
    const app = createTestApp()
    const tierState = envelope()
    tierState.pools.anthropic.profiles = ["work"]

    expect((await update(app, { routingManagedExcludedProfiles: ["work"], routingLoanerTiers: tierState })).status).toBe(400)
    const refused = await app.fetch(exact("prioritized"))
    expect(refused.status).toBe(503)
    expect(await refused.json()).not.toHaveProperty("error.reason")
    expect((await app.fetch(anthropicRequest())).status).toBe(200)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-work"])
  })

  it("does not treat a held profile as eligible even in the unrestricted positive list", async () => {
    const app = createTestApp()
    expect((await update(app, { routingHeldProfiles: ["work"], routingLoanerTiers: envelope() })).status).toBe(200)

    const response = await app.fetch(exact("unrestricted"))
    expect(response.status).toBe(503)
    expect(await response.json()).not.toHaveProperty("error.reason")
    expect(queryCalls).toEqual([])
  })

  it.each([["active", "usage"], ["priority", "usage"], ["priority", "weekly"]] as const)("only unrestricted passes a local Claude reserve in %s mode (%s), never a spent plan", async (routing, reserve) => {
    const app = createTestApp()
    const { pools: { anthropic } } = envelope()
    if (reserve === "weekly") setSetting("weeklyReserve", { work: 20 })
    expect((await update(app, { routing, usageReserves: reserve === "usage" ? { work: { seven_day: { floor: 50, ceiling: 50 } } } : {},
      routingLoanerTiers: { version: 1, pools: { anthropic: { ...anthropic, prioritized: ["work"] } } },
    })).status).toBe(200)
    const resetsAt = Date.now() + 3_600_000
    rateLimitStore.record("work", { rateLimitType: "seven_day", status: "allowed", utilization: 0.9, resetsAt })
    try {
      expect((await app.fetch(exact("prioritized"))).status).toBe(503)
      expect((await app.fetch(exact("unrestricted"))).status).toBe(200)
      expect((await app.fetch(anthropicRequest())).status).toBe(200)
      rateLimitStore.record("work", { rateLimitType: "seven_day", status: "rejected", utilization: 1, resetsAt })
      expect((await app.fetch(exact("unrestricted"))).status).toBe(503)
      expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-work", "token-personal"])
    } finally {
      setSetting("usageReserves", {})
      setSetting("weeklyReserve", undefined)
      rateLimitStore.clear("work")
    }
  })

  it.each(["active", "priority"])("no tier passes a strict Claude reserve in %s mode, though a person who forces the account does", async routing => {
    const app = createTestApp()
    const { pools: { anthropic } } = envelope()
    expect((await update(app, { routing, usageReserves: { work: { seven_day: { floor: 50, ceiling: 50 }, strict: true } },
      routingLoanerTiers: { version: 1, pools: { anthropic: { ...anthropic, unrestricted: ["work", "personal"] } } },
    })).status).toBe(200)
    const resetsAt = Date.now() + 3_600_000
    const used = (utilization: number) => rateLimitStore.record("work", { rateLimitType: "seven_day", status: "allowed", utilization, resetsAt })
    const send = async () => { expect((await app.fetch(exact("unrestricted"))).status).toBe(200) }
    try {
      used(0.4)
      await send()
      used(0.5)
      await send()
      setSetting("allowForcingForbiddenProfile", true)
      expect((await app.fetch(new Request("http://localhost/profiles/active", {
        method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ profile: "work", force: true }),
      }))).status).toBe(200)
      await send()
      expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-work", "token-personal", "token-work"])
    } finally {
      setSetting("forcedActiveProfile", undefined)
      setSetting("allowForcingForbiddenProfile", undefined)
      setSetting("usageReserves", {})
      rateLimitStore.clear("work")
    }
  })

  it.each(["usage-reserve", "spent"])("requires an unrestricted reserve receipt and honors a conflicting %s reason", async reason => {
    const app = createTestApp()
    const { pools: { anthropic } } = envelope()
    expect((await update(app, {
      routingManagedExcludedProfiles: ["work"],
      routingManagedExclusionEvidence: { version: 1, observedAt: anthropic.observedAt, reasons: { work: reason } },
      routingLoanerTiers: { version: 1, pools: { anthropic: { ...anthropic, relievedBaselineReserveIds: ["work"] } } },
    })).status).toBe(200)
    expect((await app.fetch(exact("unrestricted"))).status).toBe(reason === "usage-reserve" ? 200 : 503)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(reason === "usage-reserve" ? ["token-work"] : [])
  })

  it.each([false, true])("keeps Claude reserve relief on fallback without reaching a held profile (held: %s)", async held => {
    const app = createTestApp()
    const { pools: { anthropic } } = envelope()
    expect((await update(app, { routing: "priority", routingHeldProfiles: held ? ["personal"] : [],
      usageReserves: { work: { seven_day: { floor: 50, ceiling: 50 } }, personal: { seven_day: { floor: 50, ceiling: 50 } } },
      routingLoanerTiers: { version: 1, pools: { anthropic: { ...anthropic, unrestricted: ["work", "personal"] } } },
    })).status).toBe(200)
    const resetsAt = Date.now() + 3_600_000
    for (const id of ["work", "personal"]) rateLimitStore.record(id, { rateLimitType: "seven_day", status: "allowed", utilization: 0.9, resetsAt })
    beforeSdkResult = () => {
      beforeSdkResult = undefined
      throw new Error("Claude Code returned an error result: Your Claude Max subscription is inactive — update your payment method to continue.")
    }
    try {
      expect((await app.fetch(exact("unrestricted", path, "claude-fable-5-2"))).status).toBe(held ? 402 : 200)
      expect(queryCalls.map(call => call.oauthToken)).toEqual(held ? ["token-work"] : ["token-work", "token-personal"])
    } finally {
      beforeSdkResult = undefined
      rateLimitStore.clear("work")
      rateLimitStore.clear("personal")
      setSetting("usageReserves", {})
    }
  })

  it("does not restore a cleared pool from the same observation and keeps routing writes atomic", async () => {
    const app = createTestApp()
    const tierState = envelope()
    expect((await update(app, { routingLoanerTiers: tierState })).status).toBe(200)
    expect((await update(app, { profileOrder: ["personal", "work"] })).status).toBe(200)
    expect((await app.fetch(exact("unrestricted"))).status).toBe(200)
    expect((await update(app, { routingManagedExcludedProfiles: ["personal"] })).status).toBe(200)

    expect((await update(app, { routingManagedExcludedProfiles: [], routingLoanerTiers: tierState })).status).toBe(409)
    const settings = await app.fetch(new Request("http://localhost/settings/api/routing"))
    expect(await settings.json()).toMatchObject({ capabilities: expect.arrayContaining(["loaner-routing-tiers-v1"]),
      routingLoanerTiers: { version: 1, pools: {} }, routingManagedExcludedProfiles: ["personal"] })
    expect((await app.fetch(exact("unrestricted"))).status).toBe(503)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-work"])
  })

  it("does not lift a typed hard managed exclusion even with a contradictory relief receipt", async () => {
    const app = createTestApp()
    const { pools: { anthropic } } = envelope()
    expect((await update(app, {
      routingManagedExcludedProfiles: ["work"],
      routingManagedExclusionEvidence: { version: 1, observedAt: anthropic.observedAt, reasons: { work: "cybersec-preserved" } },
      routingLoanerTiers: { version: 1, pools: { anthropic: { ...anthropic, relievedBaselineLoanerIds: ["work"] } } },
    })).status).toBe(200)
    const request = exact("unrestricted")
    request.headers.set("x-meridian-cybersec-preservation", "off")

    expect(await (await app.fetch(request)).json()).toMatchObject({ error: { code: "loaner_tier_unavailable" } })
    expect(queryCalls).toEqual([])
  })

  it("keeps the same auth gate on the prefixed endpoint", async () => {
    process.env.MERIDIAN_API_KEY = "scratch-api-key"
    const app = createTestApp()

    expect((await app.fetch(exact("unrestricted"))).status).toBe(401)
    expect(queryCalls).toEqual([])
  })

  it("expires the positive receipt at the supplied boundary without falling back to plain", async () => {
    const app = createTestApp()
    const tierState = envelope()
    const clock = spyOn(Date, "now").mockReturnValue(tierState.pools.anthropic.observedAt)
    try {
      expect((await update(app, { routingLoanerTiers: tierState })).status).toBe(200)
      clock.mockReturnValue(tierState.pools.anthropic.validUntil)

      expect((await app.fetch(exact("unrestricted"))).status).toBe(503)
      expect(queryCalls).toEqual([])
    } finally {
      clock.mockRestore()
    }
  })

  it.each(["seven_day_fable", "seven_day_overage_included"])("skips a freshly spent %s on first exact dispatch without affecting Sonnet or plain routing", async bucket => {
    const app = createTestApp()
    const tierState = envelope()
    tierState.pools.anthropic.unrestricted = ["work", "personal"]
    expect((await update(app, { routingLoanerTiers: tierState })).status).toBe(200)
    const reset = Date.now() + 3_600_000
    try {
      expect(await fetchOAuthUsage({ profileId: "work", force: true,
        store: { read: async () => ({ claudeAiOauth: { accessToken: "scratch", refreshToken: "scratch", expiresAt: reset } }), write: async () => true },
        fetchImpl: async () => Response.json({ [bucket]: { utilization: 100, resets_at: new Date(reset).toISOString() } }),
      })).toMatchObject({ windows: [{ type: bucket, utilization: 1, resetsAt: reset }] })

      for (const model of ["claude-fable-5-2", "claude-mythos-5-2", "claude-sonnet-4-6"]) {
        expect((await app.fetch(exact("unrestricted", path, model))).status).toBe(200)
      }
      expect((await app.fetch(anthropicRequest("/v1/messages", undefined, "claude-fable-5-2"))).status).toBe(200)
      expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-personal", "token-personal", "token-work", "token-work"])
    } finally {
      clearOAuthUsageForProfile("work")
    }
  })

  it("rechecks newly spent Fable evidence before retrying the same exact-tier SDK dispatch", async () => {
    const app = createTestApp()
    expect((await update(app, { routingLoanerTiers: envelope() })).status).toBe(200)
    beforeSdkResult = () => {
      beforeSdkResult = undefined
      rateLimitStore.record("work", { rateLimitType: "seven_day_fable", status: "allowed", utilization: 1, resetsAt: Date.now() + 3_600_000 })
      throw new Error("429 rate limit exceeded")
    }
    try {
      const response = await app.fetch(exact("unrestricted", path, "claude-fable-5-2"))

      expect(response.status).toBe(503)
      const body = await response.json()
      expect(body).toMatchObject({ error: { code: "loaner_tier_unavailable" } })
      expect(body).not.toHaveProperty("error.reason")
      expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-work"])
    } finally {
      beforeSdkResult = undefined
      rateLimitStore.clear("work")
    }
  })

  it.each([
    { reason: "stale observation", age: 120_001, untilReset: 3_600_000, utilization: 1 },
    { reason: "elapsed reset", age: 0, untilReset: -1, utilization: 1 },
    { reason: "unknown utilization", age: 0, untilReset: 3_600_000, utilization: undefined },
  ])("does not infer spent Fable quota from $reason", async ({ age, untilReset, utilization }) => {
    const app = createTestApp()
    expect((await update(app, { routingLoanerTiers: envelope() })).status).toBe(200)
    const now = Date.now()
    rateLimitStore.record("work", { rateLimitType: "seven_day_fable", status: "allowed", utilization, resetsAt: now + untilReset }, now - age)
    try {
      expect((await app.fetch(exact("unrestricted", path, "claude-fable-5-2"))).status).toBe(200)
      expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-work"])
    } finally {
      rateLimitStore.clear("work")
    }
  })
})

async function responseErrorType(response: Response): Promise<string | undefined> {
  const body: unknown = await response.json()
  if (!body || typeof body !== "object" || !("error" in body)) return undefined
  const error = body.error
  if (!error || typeof error !== "object" || !("type" in error)) return undefined
  return typeof error.type === "string" ? error.type : undefined
}

beforeEach(async () => {
  queryCalls = []
  await clearSessionCache()
  resetActiveProfile()
  resetFollowActive()
  setSetting("routingExcludedProfiles", [])
  setSetting("routingManagedExcludedProfiles", [])
  setSetting("routingHeldProfiles", [])
  setSetting("routing", "active")
  setSetting("profileOrder", [])
  delete process.env.MERIDIAN_API_KEY
  delete process.env.MERIDIAN_FOLLOW_ACTIVE
  delete process.env.MERIDIAN_ROUTING
  delete process.env.MERIDIAN_PROFILE_ORDER
})

afterEach(() => {
  setSetting("routingExcludedProfiles", [])
  setSetting("routingManagedExcludedProfiles", [])
  setSetting("routingHeldProfiles", [])
  setSetting("routing", "active")
  setSetting("profileOrder", [])
  resetFollowActive()
  delete process.env.MERIDIAN_API_KEY
  delete process.env.MERIDIAN_FOLLOW_ACTIVE
  delete process.env.MERIDIAN_ROUTING
  delete process.env.MERIDIAN_PROFILE_ORDER
})

afterAll(() => {
  if (savedDesignTokenPath === undefined) delete process.env.MERIDIAN_DESIGN_TOKEN_PATH
  else process.env.MERIDIAN_DESIGN_TOKEN_PATH = savedDesignTokenPath
  rmSync(designDir, { recursive: true, force: true })
})

describe("routing exclusion settings", () => {
  it("does not persist any fields when a composite routing update is invalid", async () => {
    // Given
    setSetting("routing", "active")
    setSetting("profileOrder", ["work", "personal"])
    setSetting("routingExcludedProfiles", ["personal"])
    const app = createTestApp()

    // When
    const put = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        routing: "sticky",
        profileOrder: ["personal", "work"],
        routingExcludedProfiles: "work",
      }),
    }))
    const get = await app.fetch(new Request("http://localhost/settings/api/routing"))
    const body = await get.json() as {
      routing: string
      profileOrder: string[]
      routingExcludedProfiles: string[]
    }

    // Then
    expect(put.status).toBe(400)
    expect(body.routing).toBe("active")
    expect(body.profileOrder).toEqual(["work", "personal"])
    expect(body.routingExcludedProfiles).toEqual(["personal"])
  })

  it("reports the implicit default profile as active when no profiles are configured", async () => {
    // Given
    const app = createProxyServer({ port: 0, host: "127.0.0.1", profiles: [] }).app

    // When
    const response = await app.fetch(new Request("http://localhost/profiles/list"))
    const body = await response.json() as { activeProfile: string | null; profiles: unknown[] }

    // Then
    expect(response.status).toBe(200)
    expect(body.activeProfile).toBe("default")
    expect(body.profiles).toEqual([])
  })

  it("persists unknown future profile ids through the routing API", async () => {
    // Given
    const app = createTestApp()

    // When
    const put = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ routingExcludedProfiles: ["work", "future-profile"] }),
    }))

    // Then
    expect(put.status).toBe(200)
    const get = await app.fetch(new Request("http://localhost/settings/api/routing"))
    const body: unknown = await get.json()
    expect(body).toMatchObject({ routingExcludedProfiles: ["work", "future-profile"] })
  })

  it("replaces managed exclusions without deleting manual exclusions", async () => {
    // Given
    setSetting("routingExcludedProfiles", ["work"])
    setSetting("routingManagedExcludedProfiles", ["personal"])
    const app = createTestApp()

    // When
    const put = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ routingManagedExcludedProfiles: ["future-profile"] }),
    }))

    // Then
    expect(put.status).toBe(200)
    const get = await app.fetch(new Request("http://localhost/settings/api/routing"))
    const body: unknown = await get.json()
    expect(body).toMatchObject({
      routingExcludedProfiles: ["work"],
      routingManagedExcludedProfiles: ["future-profile"],
    })
  })

  it("moves active state to an eligible profile when exclusions change", async () => {
    // Given
    setActiveProfile("work")
    const app = createTestApp()

    // When
    const put = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ routingManagedExcludedProfiles: ["work"] }),
    }))
    const listed = await app.fetch(new Request("http://localhost/profiles/list"))
    const body = await listed.json() as {
      activeProfile: string
      profiles: Array<{ readonly id: string; readonly isActive: boolean }>
    }

    // Then
    expect(put.status).toBe(200)
    expect(body.activeProfile).toBe("personal")
    expect(body.profiles.find(profile => profile.id === "personal")?.isActive).toBe(true)
  })
})

describe("profile mutation reconciliation", () => {
  async function withDiskProfiles(
    profiles: Array<{ readonly id: string; readonly type: "oauth-token"; readonly oauthToken: string }>,
    run: (app: TestApp) => Promise<void>,
  ): Promise<void> {
    const configDir = mkdtempSync(join(tmpdir(), "meridian-profile-mutation-"))
    const previousConfigDir = process.env.MERIDIAN_CONFIG_DIR
    process.env.MERIDIAN_CONFIG_DIR = configDir
    writeFileSync(join(configDir, "profiles.json"), `${JSON.stringify(profiles, null, 2)}\n`)
    invalidateDiskProfileCache()
    enableDiskProfileDiscovery()
    try {
      await run(createProxyServer({ port: 0, host: "127.0.0.1" }).app)
    } finally {
      setSetting("routingExcludedProfiles", [])
      setSetting("routingManagedExcludedProfiles", [])
      resetActiveProfile()
      resetDiskProfileDiscovery()
      invalidateDiskProfileCache()
      if (previousConfigDir === undefined) delete process.env.MERIDIAN_CONFIG_DIR
      else process.env.MERIDIAN_CONFIG_DIR = previousConfigDir
      rmSync(configDir, { recursive: true, force: true })
    }
  }

  it("moves active state away from a renamed profile excluded by its former name", async () => {
    await withDiskProfiles([...PROFILES], async (app) => {
      // Given
      setActiveProfile("work")
      setSetting("routingExcludedProfiles", ["work"])

      // When
      const response = await app.fetch(new Request("http://localhost/profiles/rename", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "work", to: "employer" }),
      }))

      // Then
      expect(response.status).toBe(200)
      expect(getActiveProfileId()).toBe("personal")
    })
  })

  it("skips excluded profiles when replacing a removed active profile", async () => {
    await withDiskProfiles([
      ...PROFILES,
      { id: "backup", type: "oauth-token", oauthToken: "token-backup" },
    ], async (app) => {
      // Given
      setActiveProfile("work")
      setSetting("routingExcludedProfiles", ["personal"])

      // When
      const response = await app.fetch(new Request("http://localhost/profiles/claude/remove", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ profile: "work" }),
      }))

      // Then
      expect(response.status).toBe(200)
      expect(getActiveProfileId()).toBe("backup")
    })
  })
})

describe("work routing exclusions", () => {
  it.each(["active", "sticky", "priority", "active+priority"])("skips an excluded profile in %s routing", async (routing) => {
    // Given
    process.env.MERIDIAN_ROUTING = routing
    process.env.MERIDIAN_PROFILE_ORDER = "work,personal"
    setSetting("routingExcludedProfiles", ["work"])
    const app = createTestApp()

    // When
    const response = await app.fetch(anthropicRequest())

    // Then
    expect(response.status).toBe(200)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-personal"])
  })

  it("keeps the preferred profile when the exclusion list is empty", async () => {
    // Given
    process.env.MERIDIAN_ROUTING = "priority"
    process.env.MERIDIAN_PROFILE_ORDER = "work,personal"
    const app = createTestApp()

    // When
    const response = await app.fetch(anthropicRequest())

    // Then
    expect(response.status).toBe(200)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-work"])
  })

  it("does not route work to an excluded followed profile", async () => {
    // Given
    process.env.MERIDIAN_FOLLOW_ACTIVE = "http://127.0.0.1:3456"
    setFollowStateForTesting({ lastGood: { profileId: "work", at: Date.now() } })
    setSetting("routingExcludedProfiles", ["work"])
    const app = createTestApp()

    // When
    const response = await app.fetch(anthropicRequest())

    // Then
    expect(response.status).toBe(200)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-personal"])
  })

  it("keeps an exclusion attached after the profile is renamed", async () => {
    // Given
    setSetting("routingExcludedProfiles", ["work"])
    const app = createRenamedTestApp()

    // When
    const response = await app.fetch(anthropicRequest())

    // Then
    expect(response.status).toBe(200)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-personal"])
  })

  it("rejects an excluded renamed profile requested through its alias", async () => {
    // Given
    setSetting("routingExcludedProfiles", ["employer"])
    const app = createRenamedTestApp()

    // When
    const response = await app.fetch(anthropicRequest("/v1/messages", "work"))

    // Then
    expect(response.status).toBe(409)
    expect(await responseErrorType(response)).toBe("profile_excluded")
    expect(queryCalls).toHaveLength(0)
  })

  it("returns 409 without provider traffic for an explicitly excluded Anthropic target", async () => {
    // Given
    setSetting("routingExcludedProfiles", ["work"])
    const app = createTestApp()

    // When
    const response = await app.fetch(anthropicRequest("/v1/messages", "work"))

    // Then
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      type: "error",
      error: {
        type: "profile_excluded",
        message: WORK_EXCLUDED,
        decided_by: DECIDED_BY,
        recovery: { kind: "person", retry_at: null, reason: "account_excluded" },
      },
    })
    expect(queryCalls).toHaveLength(0)
  })

  it("serves a pin to a profile only the managed list excludes on that profile", async () => {
    // Given: the supervisor's list takes both accounts out of unpinned work
    setSetting("routingManagedExcludedProfiles", ["work", "personal"])
    const app = createTestApp()

    // When
    const response = await app.fetch(anthropicRequest("/v1/messages", "work"))

    // Then: an explicit pin is the user choosing the account
    expect(response.status).toBe(200)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-work"])
  })

  it("serves a managed-excluded pin through OpenAI compatibility", async () => {
    setSetting("routingManagedExcludedProfiles", ["work"])
    const app = createTestApp()

    const response = await app.fetch(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-meridian-profile": "work" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "work" }] }),
    }))

    expect(response.status).toBe(200)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-work"])
  })

  it("still refuses a pin the user's own list excludes when the managed list names it too", async () => {
    setSetting("routingExcludedProfiles", ["work"])
    setSetting("routingManagedExcludedProfiles", ["work"])
    const app = createTestApp()

    const response = await app.fetch(anthropicRequest("/v1/messages", "work"))

    expect(response.status).toBe(409)
    expect(await responseErrorType(response)).toBe("profile_excluded")
    expect(queryCalls).toHaveLength(0)
  })

  it("keeps unpinned work off a managed-excluded profile", async () => {
    setActiveProfile("work")
    setSetting("routingManagedExcludedProfiles", ["work"])
    const app = createTestApp()

    const response = await app.fetch(anthropicRequest())

    expect(response.status).toBe(200)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-personal"])
  })

  it("returns 503 without provider traffic when no automatic target is eligible", async () => {
    // Given
    setSetting("routingExcludedProfiles", ["work", "personal"])
    const app = createTestApp()

    // When
    const response = await app.fetch(anthropicRequest())

    // Then
    expect(response.status).toBe(503)
    expect(await responseErrorType(response)).toBe("no_eligible_profiles")
    expect(queryCalls).toHaveLength(0)
  })

  it("combines manual and managed exclusions for work routing", async () => {
    // Given
    setSetting("routingExcludedProfiles", ["work"])
    setSetting("routingManagedExcludedProfiles", ["personal"])
    const app = createTestApp()

    // When
    const response = await app.fetch(anthropicRequest())

    // Then: the managed list took the last account, so it is a capacity wait.
    expect(response.status).toBe(429)
    const body = await response.json() as { error?: { code?: string } }
    expect(body.error?.code).toBe("no_routable_account")
    expect(queryCalls).toHaveLength(0)
  })

  it("rejects switching the active profile to an excluded target", async () => {
    // Given
    setSetting("routingExcludedProfiles", ["work"])
    const app = createTestApp()

    // When
    const response = await app.fetch(new Request("http://localhost/profiles/active", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: "work" }),
    }))

    // Then
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      type: "error",
      error: {
        type: "profile_excluded",
        message: WORK_EXCLUDED,
        decided_by: DECIDED_BY,
        recovery: { kind: "person", retry_at: null, reason: "account_excluded" },
      },
      // Additive: why, in words, for the page's dialog.
      refusal: expect.objectContaining({ kind: "excluded", profile: "work", forceable: false }),
    })
  })

  it("preserves the exclusion contract through OpenAI compatibility", async () => {
    // Given
    setSetting("routingExcludedProfiles", ["work"])
    const app = createTestApp()

    // When
    const response = await app.fetch(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-meridian-profile": "work" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "work" }] }),
    }))

    // Then
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      type: "error",
      error: {
        type: "profile_excluded",
        // The OpenAI translation keeps the type, message and recovery; the message names the deciding Meridian.
        message: WORK_EXCLUDED,
        recovery: { kind: "person", retry_at: null, reason: "account_excluded" },
      },
    })
    expect(queryCalls).toHaveLength(0)
  })

  it("preserves the exclusion contract through the OpenAI Responses API", async () => {
    // Given
    setSetting("routingExcludedProfiles", ["work"])
    const app = createTestApp()

    // When
    const response = await app.fetch(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "x-meridian-profile": "work" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", input: "work", stream: false }),
    }))

    // Then
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: {
        type: "profile_excluded",
        message: WORK_EXCLUDED,
        code: null,
        recovery: { kind: "person", retry_at: null, reason: "account_excluded" },
      },
    })
    expect(queryCalls).toHaveLength(0)
  })
})

describe("Design and warm routing", () => {
  it("uses an eligible profile for an automatic Design request", async () => {
    // Given
    setSetting("routingExcludedProfiles", ["work"])
    const app = createTestApp()
    const originalFetch = globalThis.fetch
    const capture: { authorization: string | null } = { authorization: null }
    globalThis.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>): Promise<Response> => {
        capture.authorization = new Headers(args[1]?.headers).get("authorization")
        return new Response("{}", { status: 200 })
      },
      { preconnect: originalFetch.preconnect },
    )

    try {
      // When
      const response = await app.fetch(new Request("http://localhost/v1/design/mcp", { method: "POST", body: "{}" }))

      // Then
      expect(response.status).toBe(200)
      expect(capture.authorization).toBe("Bearer token-personal")
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it("rejects an explicitly excluded Design target before upstream traffic", async () => {
    // Given
    setSetting("routingExcludedProfiles", ["work"])
    const app = createTestApp()

    // When
    const response = await app.fetch(new Request("http://localhost/v1/design/mcp", {
      method: "POST",
      headers: { "x-meridian-profile": "work" },
      body: "{}",
    }))

    // Then
    expect(response.status).toBe(409)
    expect(await responseErrorType(response)).toBe("profile_excluded")
  })

  it("warms an excluded profile with the server-owned fixed request only", async () => {
    // Given
    process.env.MERIDIAN_API_KEY = "warm-secret"
    setSetting("routingExcludedProfiles", ["work"])
    const app = createTestApp()

    // When
    const response = await app.fetch(new Request("http://localhost/profiles/work/warm", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "warm-secret" },
      body: JSON.stringify({ model: "attacker-model", max_tokens: 999, messages: [{ role: "user", content: "attacker prompt" }] }),
    }))

    // Then
    expect(response.status).toBe(200)
    expect(queryCalls).toHaveLength(1)
    expect(queryCalls[0]?.oauthToken).toBe("token-work")
    expect(queryCalls[0]?.model).toBe("haiku")
    expect(queryCalls[0]?.promptTexts).toEqual(["hi"])
  })

  it("does not let warm calls seed resumable work sessions", async () => {
    // Given
    const app = createTestApp()
    setSetting("routingExcludedProfiles", ["work"])

    // When
    const warmResponse = await app.fetch(new Request("http://localhost/profiles/work/warm", { method: "POST" }))
    setSetting("routingExcludedProfiles", [])
    const workResponse = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-meridian-agent": "openai", "x-meridian-profile": "work" },
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 8,
        stream: false,
        messages: [
          { role: "user", content: "hi" },
          { role: "user", content: "actual work" },
        ],
      }),
    }))

    // Then
    expect(warmResponse.status).toBe(200)
    expect(workResponse.status).toBe(200)
    expect(queryCalls).toHaveLength(2)
    expect(queryCalls[0]?.resume).toBeUndefined()
    expect(queryCalls[1]?.resume).toBeUndefined()
  })

  it("requires API authentication for the warm endpoint", async () => {
    // Given
    process.env.MERIDIAN_API_KEY = "warm-secret"
    const app = createTestApp()

    // When
    const response = await app.fetch(new Request("http://localhost/profiles/work/warm", { method: "POST" }))

    // Then
    expect(response.status).toBe(401)
    expect(queryCalls).toHaveLength(0)
  })
})

describe("held profiles", () => {
  async function holdWork(app: TestApp): Promise<Response> {
    return app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ routingHeldProfiles: ["work"] }),
    }))
  }

  it("keeps unpinned work off a held profile, the active one included", async () => {
    setActiveProfile("work")
    const app = createTestApp()

    expect((await holdWork(app)).status).toBe(200)
    const routing = await (await app.fetch(new Request("http://localhost/settings/api/routing"))).json()
    expect(routing).toMatchObject({ routingHeldProfiles: ["work"], routingManagedExcludedProfiles: [] })
    expect(getActiveProfileId()).toBe("personal")

    const response = await app.fetch(anthropicRequest())
    expect(response.status).toBe(200)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-personal"])
  })

  it("serves a request pinned to a held profile there", async () => {
    const app = createTestApp()
    await holdWork(app)

    const response = await app.fetch(anthropicRequest("/v1/messages", "work"))
    expect(response.status).toBe(200)
    expect(queryCalls.map(call => call.oauthToken)).toEqual(["token-work"])
  })

  it("refuses to make a held profile the active one", async () => {
    const app = createTestApp()
    await holdWork(app)

    const response = await app.fetch(new Request("http://localhost/profiles/active", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: "work" }),
    }))
    expect(response.status).toBe(409)
    expect(await responseErrorType(response)).toBe("profile_held")
  })

  it("rejects a held list that is not an array of ids", async () => {
    const app = createTestApp()
    const response = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ routingHeldProfiles: "work" }),
    }))
    expect(response.status).toBe(400)
  })
})
