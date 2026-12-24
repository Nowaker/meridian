/**
 * POST /profiles/active against a profile something keeps out of work: the
 * refusal says why and who, and with "Allow forcing a forbidden profile" on,
 * `force: true` activates it anyway and keeps it active until released.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assistantMessage, withMockSdkSessionId } from "./helpers"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { installModelsMock } from "./modelsMock"

let queryTokens: Array<string | undefined> = []
let onAuthRead: ((profile?: string) => void) | undefined
/** Tokens whose account refuses with its five-hour limit. */
let spentTokens = new Set<string>()
const SESSION_LIMIT = "Claude Code returned an error result: You've hit your session limit \u00b7 resets 12:30am (America/Chicago)"

installSdkMock(() => ({
  query: (params: { prompt: unknown; options?: { env?: Record<string, string> } }) => {
    queryTokens.push(params.options?.env?.CLAUDE_CODE_OAUTH_TOKEN)
    if (spentTokens.has(params.options?.env?.CLAUDE_CODE_OAUTH_TOKEN ?? "")) throw new Error(SESSION_LIMIT)
    return (async function* () {
      yield withMockSdkSessionId(assistantMessage([{ type: "text", text: "ok" }]), params.options)
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "profile-force-activation.test.ts")

installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_context: unknown, run: () => unknown) => run(),
}))

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

installModelsMock(() => ({
  getClaudeAuthStatusAsync: async (profile?: string) => {
    onAuthRead?.(profile)
    return { loggedIn: true, subscriptionType: "max" }
  },
}))

const designDir = mkdtempSync(join(tmpdir(), "meridian-force-activation-"))
const savedDesignTokenPath = process.env.MERIDIAN_DESIGN_TOKEN_PATH
process.env.MERIDIAN_DESIGN_TOKEN_PATH = join(designDir, "missing-token.json")

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { getActiveProfileId, resetActiveProfile, setActiveProfile } = await import("../proxy/profiles")
const { resetFollowActive } = await import("../proxy/followActive")
const { setSetting } = await import("../settings")
const { rateLimitStore } = await import("../proxy/rateLimitStore")

const PROFILES = [
  { id: "own", type: "oauth-token" as const, oauthToken: "token-own" },
  { id: "loaner-bob", type: "oauth-token" as const, oauthToken: "token-loaner" },
]

type Refusal = {
  kind: string
  profile: string
  by: string
  reason: string
  forceable: boolean
  forceAllowed: boolean
  forced?: { profile: string; until: number }
}
type ActivationReply = {
  success?: boolean
  activeProfile?: string
  code?: string
  error?: unknown
  refusal?: Refusal
  forced?: { profile: string; forcedAt: number; until: number } | null
}

function app(profiles: Array<(typeof PROFILES)[number]> = PROFILES) {
  return createProxyServer({ port: 0, host: "127.0.0.1", profiles, defaultProfile: "own" }).app
}

async function activate(target: ReturnType<typeof app>, body: Record<string, unknown>, origin?: string): Promise<{ status: number; body: ActivationReply }> {
  const res = await target.fetch(new Request("http://localhost/profiles/active", {
    method: "POST",
    headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  }))
  return { status: res.status, body: await res.json() as ActivationReply }
}

async function putRouting(target: ReturnType<typeof app>, body: Record<string, unknown>): Promise<number> {
  const res = await target.fetch(new Request("http://localhost/settings/api/routing", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }))
  return res.status
}

async function routing(target: ReturnType<typeof app>): Promise<Record<string, unknown>> {
  return await (await target.fetch(new Request("http://localhost/settings/api/routing"))).json() as Record<string, unknown>
}

const turn = (target: ReturnType<typeof app>, tier?: string) => target.fetch(new Request(`http://localhost${tier ? "/loaner-tiers/v1" : ""}/v1/messages`, {
  method: "POST",
  headers: { "content-type": "application/json", ...(tier ? { "x-meridian-loaner-tier": tier } : {}) },
  body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 32, stream: false, messages: [{ role: "user", content: "hi" }] }),
}))

function resetSettings(): void {
  setSetting("routingExcludedProfiles", [])
  setSetting("routingManagedExcludedProfiles", [])
  setSetting("routingHeldProfiles", [])
  setSetting("routingManagedReasons", undefined)
  setSetting("allowForcingForbiddenProfile", undefined)
  setSetting("forcedActiveProfile", undefined)
  setSetting("routing", "active")
  setSetting("profileOrder", [])
}

beforeEach(async () => {
  queryTokens = []
  spentTokens = new Set()
  rateLimitStore.clear()
  await clearSessionCache()
  resetActiveProfile()
  resetFollowActive()
  resetSettings()
  setActiveProfile("own")
})

afterEach(() => {
  onAuthRead = undefined
  resetSettings()
  resetActiveProfile()
})

afterAll(() => {
  if (savedDesignTokenPath === undefined) delete process.env.MERIDIAN_DESIGN_TOKEN_PATH
  else process.env.MERIDIAN_DESIGN_TOKEN_PATH = savedDesignTokenPath
  rmSync(designDir, { recursive: true, force: true })
})

describe("activating a forbidden profile", () => {
  it("says who excluded it and why, in words, keeping the old error type", async () => {
    setSetting("routingManagedExcludedProfiles", ["loaner-bob"])
    setSetting("routingManagedReasons", { "loaner-bob": "Vibeterm fleet policy: loaner outside its harvest window" })
    const reply = await activate(app(), { profile: "loaner-bob" })

    expect(reply.status).toBe(409)
    expect(reply.body.error).toMatchObject({ type: "profile_excluded" })
    expect(reply.body.refusal).toMatchObject({
      kind: "managed_excluded",
      profile: "loaner-bob",
      reason: "Vibeterm fleet policy: loaner outside its harvest window",
      forceable: true,
      forceAllowed: false,
    })
    expect(getActiveProfileId()).toBe("own")
  })

  it("refuses force while the setting is off", async () => {
    setSetting("routingManagedExcludedProfiles", ["loaner-bob"])
    const reply = await activate(app(), { profile: "loaner-bob", force: true })

    expect(reply.status).toBe(409)
    expect(reply.body.code).toBe("force_disabled")
    expect(reply.body.refusal?.forceAllowed).toBe(false)
    expect(getActiveProfileId()).toBe("own")
  })

  it("never forces past the user's own exclusion", async () => {
    setSetting("routingExcludedProfiles", ["loaner-bob"])
    setSetting("allowForcingForbiddenProfile", true)
    const reply = await activate(app(), { profile: "loaner-bob", force: true })

    expect(reply.status).toBe(409)
    expect(reply.body.refusal).toMatchObject({ kind: "excluded", forceable: false })
    expect(getActiveProfileId()).toBe("own")
  })

  it("saves the setting through the routing API, off by default", async () => {
    const target = app()
    expect((await routing(target)).allowForcingForbiddenProfile).toBe(false)
    expect(await putRouting(target, { allowForcingForbiddenProfile: "yes" })).toBe(400)
    expect(await putRouting(target, { allowForcingForbiddenProfile: true })).toBe(200)
    expect((await routing(target)).allowForcingForbiddenProfile).toBe(true)
  })

  it("forces it when allowed, and the force outlasts the supervisor's next write", async () => {
    setSetting("routingManagedExcludedProfiles", ["loaner-bob"])
    setSetting("allowForcingForbiddenProfile", true)
    const target = app()
    const reply = await activate(target, { profile: "loaner-bob", force: true })

    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ success: true, activeProfile: "loaner-bob", forced: { profile: "loaner-bob" } })
    expect(getActiveProfileId()).toBe("loaner-bob")

    // The supervisor's tick rewrites its list naming the account again.
    expect(await putRouting(target, { routingManagedExcludedProfiles: ["loaner-bob"] })).toBe(200)
    expect(getActiveProfileId()).toBe("loaner-bob")

    const settings = await routing(target)
    expect(settings.routingManagedExcludedProfiles).toEqual(["loaner-bob"])
    expect(settings.forcedActiveProfile).toMatchObject({ profile: "loaner-bob" })
    expect(settings.capabilities).toContain("forced-active-profile")

    // Ordinary work still keeps off it.
    expect((await turn(target)).status).toBe(200)
    expect(queryTokens).toEqual(["token-own"])

    const listed = await (await target.fetch(new Request("http://localhost/profiles/list"))).json() as {
      forcedActiveProfile: { profile: string } | null
      profiles: Array<{ id: string; forced: { until: number } | null }>
    }
    expect(listed.forcedActiveProfile).toMatchObject({ profile: "loaner-bob" })
    expect(listed.profiles.find(p => p.id === "loaner-bob")?.forced).not.toBeNull()
    expect(listed.profiles.find(p => p.id === "own")?.forced).toBeNull()
  })

  it("refuses a switch away from a forced profile unless the force is released with it", async () => {
    setSetting("routingManagedExcludedProfiles", ["loaner-bob"])
    setSetting("allowForcingForbiddenProfile", true)
    const target = app()
    expect((await activate(target, { profile: "loaner-bob", force: true })).status).toBe(200)

    const refused = await activate(target, { profile: "own" })
    expect(refused.status).toBe(409)
    expect(refused.body.code).toBe("profile_forced")
    expect(refused.body.refusal).toMatchObject({ kind: "forced_elsewhere", forced: { profile: "loaner-bob" } })
    expect(getActiveProfileId()).toBe("loaner-bob")

    const released = await activate(target, { profile: "own", releaseForce: true })
    expect(released.status).toBe(200)
    expect(getActiveProfileId()).toBe("own")
    expect((await routing(target)).forcedActiveProfile).toBeNull()
  })

  describe("switching from a forced profile to a managed-excluded profile", () => {
    async function prepareSwitch() {
      setSetting("routingManagedExcludedProfiles", ["loaner-bob"])
      setSetting("allowForcingForbiddenProfile", true)
      const target = app()
      const initial = await activate(target, { profile: "loaner-bob", force: true })
      expect(initial.status).toBe(200)
      const originalForce = initial.body.forced
      if (!originalForce) throw new TypeError("Expected a force record from activation")
      expect(originalForce.profile).toBe("loaner-bob")
      expect(Number.isFinite(originalForce.forcedAt) && Number.isFinite(originalForce.until)).toBe(true)
      setSetting("routingManagedExcludedProfiles", ["loaner-bob", "own"])
      return { target, originalForce }
    }

    it("offers release and force together and accepts both flags on retry", async () => {
      const { target, originalForce: { profile, forcedAt } } = await prepareSwitch()
      const initial = await activate(target, { profile: "own" })
      const forceOnly = await activate(target, { profile: "own", force: true })
      const switched = await activate(target, { profile: "own", releaseForce: true, force: true, releaseForceFor: { profile, forcedAt } })

      expect(switched).toMatchObject({ status: 200, body: { activeProfile: "own", forced: { profile: "own" } } })
      expect(getActiveProfileId()).toBe("own")
      expect((await routing(target)).forcedActiveProfile).toEqual(switched.body.forced)
      const combined = { status: 409, body: { code: "profile_forced", refusal: { kind: "forced_elsewhere", forceAllowed: false, releaseAndForce: true, forced: { profile, forcedAt } } } }
      expect([initial, forceOnly]).toMatchObject([combined, combined])
    })

    it.each([
      { cause: "personal exclusion", excluded: true, expected: { status: 409, body: { refusal: { kind: "excluded", forceable: false } } } },
      { cause: "cross-origin request", origin: "https://evil.example", expected: { status: 403, body: { code: "forbidden_origin" } } },
      { cause: "stale confirmation", stale: true, expected: { status: 409, body: { code: "profile_forced", refusal: { kind: "forced_elsewhere", releaseAndForce: true } } } },
    ])("keeps the active profile and current force record after a refused combined retry ($cause)", async ({ origin, excluded, stale, expected }) => {
      const { target, originalForce } = await prepareSwitch()
      const { profile, forcedAt, until } = originalForce
      const currentForce = stale ? { profile, forcedAt: forcedAt + 1, until: until + 1 } : originalForce
      if (stale) setSetting("forcedActiveProfile", currentForce)
      if (excluded) setSetting("routingExcludedProfiles", ["own"])

      const refused = await activate(target, { profile: "own", releaseForce: true, force: true, releaseForceFor: { profile, forcedAt } }, origin)

      expect(refused).toMatchObject(expected)
      if (stale) expect(refused.body.refusal?.forced).toEqual(currentForce)
      expect(getActiveProfileId()).toBe("loaner-bob")
      expect((await routing(target)).forcedActiveProfile).toEqual(currentForce)
    })

    it("will not release a force renewed while it checks the target login", async () => {
      const { target, originalForce: { profile, forcedAt, until } } = await prepareSwitch()
      const renewedForce = { profile, forcedAt: forcedAt + 1, until: until + 1 }
      onAuthRead = id => {
        if (id === "own") setSetting("forcedActiveProfile", renewedForce)
      }

      const refused = await activate(target, { profile: "own", releaseForce: true, force: true, releaseForceFor: { profile, forcedAt } })

      expect(refused).toMatchObject({ status: 409, body: { code: "profile_forced", refusal: { releaseAndForce: true, forced: renewedForce } } })
      expect(getActiveProfileId()).toBe("loaner-bob")
      expect((await routing(target)).forcedActiveProfile).toEqual(renewedForce)
    })
  })

  describe("exact tiers while a profile is forced", () => {
    const tierPool = (unrestricted: string[]) => {
      const observedAt = Date.now()
      return { version: 1, pools: { anthropic: {
        observedAt, validUntil: observedAt + 60_000, profiles: ["own", "loaner-bob"], prioritized: ["own"], unrestricted,
      } } }
    }
    async function forced(routingMode: string) {
      setSetting("routing", routingMode)
      setSetting("routingManagedExcludedProfiles", ["loaner-bob"])
      setSetting("allowForcingForbiddenProfile", true)
      const target = app()
      expect((await activate(target, { profile: "loaner-bob", force: true })).status).toBe(200)
      return target
    }

    it.each(["active", "active+priority"])("unrestricted work goes to the forced profile first, even with no tier published (%s)", async (mode) => {
      const target = await forced(mode)
      expect((await turn(target, "unrestricted")).status).toBe(200)
      expect(await putRouting(target, { routingLoanerTiers: tierPool(["own"]) })).toBe(200)
      expect((await turn(target, "unrestricted")).status).toBe(200)
      expect(queryTokens).toEqual(["token-loaner", "token-loaner"])
    })

    it.each(["active", "active+priority"])("prioritized work takes no notice of the force (%s)", async (mode) => {
      const target = await forced(mode)
      expect(await putRouting(target, { routingLoanerTiers: tierPool(["own"]) })).toBe(200)
      expect((await turn(target, "prioritized")).status).toBe(200)
      expect(queryTokens).toEqual(["token-own"])
    })

    it("the user's own exclusion still keeps unrestricted work off it", async () => {
      const target = await forced("active+priority")
      setSetting("routingExcludedProfiles", ["loaner-bob"])
      expect(await putRouting(target, { routingLoanerTiers: tierPool(["own"]) })).toBe(200)
      expect((await turn(target, "unrestricted")).status).toBe(200)
      expect(queryTokens).toEqual(["token-own"])
    })
  })

  it.each(["active", "active+priority"])("ordinary work is refused, not sent to the forced profile, when the supervisor allows no account (%s)", async (mode) => {
    setSetting("routing", mode)
    setSetting("routingManagedExcludedProfiles", ["own", "loaner-bob"])
    setSetting("allowForcingForbiddenProfile", true)
    const target = app()
    expect((await activate(target, { profile: "loaner-bob", force: true, releaseForce: true })).status).toBe(200)
    const refused = await turn(target)
    expect(refused.status).toBe(429)
    expect(await refused.json()).toMatchObject({ error: { code: "no_routable_account" } })
    expect(queryTokens).toEqual([])
    expect((await turn(target, "unrestricted")).status).toBe(200)
    expect(queryTokens).toEqual(["token-loaner"])
  })

  it.each(["active", "active+priority"])("ordinary work goes to an allowed account while another is forced (%s)", async (mode) => {
    setSetting("routing", mode)
    setSetting("routingManagedExcludedProfiles", ["loaner-bob"])
    setSetting("allowForcingForbiddenProfile", true)
    const target = app()
    expect((await activate(target, { profile: "loaner-bob", force: true })).status).toBe(200)
    expect((await turn(target)).status).toBe(200)
    expect(queryTokens).toEqual(["token-own"])
    expect(getActiveProfileId()).toBe("loaner-bob")
  })

  it.each(["active", "active+priority"])("ordinary work meets the forced profile's hold too (%s)", async (mode) => {
    setSetting("routing", mode)
    setSetting("routingHeldProfiles", ["loaner-bob"])
    setSetting("allowForcingForbiddenProfile", true)
    const target = app()
    expect((await activate(target, { profile: "loaner-bob", force: true })).status).toBe(200)
    expect(getActiveProfileId()).toBe("loaner-bob")
    expect((await turn(target)).status).toBe(200)
    expect(queryTokens).toEqual(["token-own"])
  })

  it.each(["active", "active+priority"])("a force ends when its account refuses for its limit, and the pointer moves on (%s)", async (mode) => {
    setSetting("routing", mode)
    setSetting("routingManagedExcludedProfiles", ["loaner-bob"])
    setSetting("allowForcingForbiddenProfile", true)
    const target = app()
    expect((await activate(target, { profile: "loaner-bob", force: true })).status).toBe(200)
    spentTokens.add("token-loaner")
    await turn(target, "unrestricted")
    expect((await routing(target)).forcedActiveProfile).toBeNull()
    expect(getActiveProfileId()).toBe("own")
  })

  it("an account already out of allowance is forced for 15 minutes, and says so first", async () => {
    setSetting("routingManagedExcludedProfiles", ["loaner-bob"])
    setSetting("allowForcingForbiddenProfile", true)
    rateLimitStore.record("loaner-bob", { status: "rejected", rateLimitType: "seven_day", utilization: 1, resetsAt: Date.now() + 86_400_000 })
    const target = app()
    expect((await activate(target, { profile: "loaner-bob" })).body.refusal).toMatchObject({ forceAllowed: true, forceNote: expect.stringContaining("15 minutes") })
    const forced = (await activate(target, { profile: "loaner-bob", force: true })).body.forced!
    expect(forced.until - forced.forcedAt).toBe(15 * 60_000)
    // A refusal elsewhere re-reads the forces; the drained one keeps its 15 minutes.
    spentTokens.add("token-own")
    await turn(target)
    expect((await routing(target)).forcedActiveProfile).toMatchObject({ profile: "loaner-bob", until: forced.until, drained: true })
    // With allowance again, the next reading gives it the full hold.
    rateLimitStore.clear()
    await turn(target)
    expect((await routing(target)).forcedActiveProfile).toEqual({ profile: "loaner-bob", forcedAt: forced.forcedAt, until: forced.forcedAt + 5 * 3_600_000 })
  })

  it("release puts the ordinary rules back at once", async () => {
    setSetting("routingManagedExcludedProfiles", ["loaner-bob"])
    setSetting("allowForcingForbiddenProfile", true)
    const target = app()
    expect((await activate(target, { profile: "loaner-bob", force: true })).status).toBe(200)

    const res = await target.fetch(new Request("http://localhost/profiles/forced/release", { method: "POST" }))
    expect(res.status).toBe(200)
    expect(getActiveProfileId()).toBe("own")
  })

  // mini, 2026-12-24: a force ended and the pointer went to the first allowed account in config order, a small one,
  // while another led the priority order. Under active+priority every running session followed it with a cold cache.
  describe("where the pointer goes when it must leave a profile", () => {
    const three = [...PROFILES, { id: "loaner-big", type: "oauth-token" as const, oauthToken: "token-big" }]

    it("a force that ends hands it to the first allowed profile in the priority order", async () => {
      setSetting("routing", "active+priority")
      setSetting("profileOrder", ["loaner-big", "loaner-bob", "own"])
      setSetting("routingManagedExcludedProfiles", ["own"])
      setSetting("allowForcingForbiddenProfile", true)
      const target = app(three)
      expect((await activate(target, { profile: "own", force: true })).status).toBe(200)
      expect(getActiveProfileId()).toBe("own")

      const res = await target.fetch(new Request("http://localhost/profiles/forced/release", { method: "POST" }))
      expect(res.status).toBe(200)
      expect(getActiveProfileId()).toBe("loaner-big")
      queryTokens = []
      expect((await turn(target)).status).toBe(200)
      expect(queryTokens).toEqual(["token-big"])
    })

    it("a supervisor's write that excludes the active profile uses the order from the same write", async () => {
      const target = app(three)
      expect(getActiveProfileId()).toBe("own")
      expect(await putRouting(target, { routingManagedExcludedProfiles: ["own"], profileOrder: ["loaner-big", "loaner-bob", "own"] })).toBe(200)
      expect(getActiveProfileId()).toBe("loaner-big")
    })
  })

  it("an expired force no longer holds anything", async () => {
    setSetting("forcedActiveProfile", { profile: "loaner-bob", forcedAt: 1, until: 2 })
    setActiveProfile("loaner-bob")
    const reply = await activate(app(), { profile: "own" })
    expect(reply.status).toBe(200)
    expect(getActiveProfileId()).toBe("own")
  })
})
