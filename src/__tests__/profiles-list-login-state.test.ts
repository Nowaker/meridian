/**
 * /profiles/list says which login state each account is in, and keeps a
 * provider Meridian cannot reach apart from an account that needs a login:
 * an outage turned every card of a fleet red "needs login", and the collector
 * watching the list paged for sign-ins nobody could do anything about.
 */
import { afterEach, describe, expect, it } from "bun:test"
import type { ClaudeAuthStatus } from "../proxy/models"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { installModelsMock } from "./modelsMock"

installSdkMock(() => ({
  query: () => (async function* () {})(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "profiles-list-login-state.test.ts")

installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
}))

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

interface CheckInfo { lastCheckedAt: number; lastSuccessAt: number; isFailure: boolean; providerUnreachable?: boolean; revalidating?: true }

const NEVER: CheckInfo = { lastCheckedAt: 0, lastSuccessAt: 0, isFailure: false }
const LIVE: CheckInfo = { lastCheckedAt: 1, lastSuccessAt: 1, isFailure: false }
const GENERIC_FAILURE: CheckInfo = { lastCheckedAt: 2, lastSuccessAt: 1, isFailure: true }
const TRANSPORT_FAILURE: CheckInfo = { lastCheckedAt: 2, lastSuccessAt: 1, isFailure: true, providerUnreachable: true }

const signedIn: ClaudeAuthStatus = { loggedIn: true, email: "a@example.com", subscriptionType: "max" }
let answers: Record<string, ClaudeAuthStatus | null> = {}
let checks: Record<string, CheckInfo> = {}

installModelsMock(() => ({
  getClaudeAuthStatusAsync: async (profileId?: string) => answers[profileId ?? "default"] ?? null,
  getAuthCacheInfo: (profileId?: string) => checks[profileId ?? "default"] ?? NEVER,
}))

const { createProxyServer } = await import("../proxy/server")
const { resetActiveProfile } = await import("../proxy/profiles")

const PROFILES = ["healthy", "signed-out", "offline", "flaky", "never"].map(id => ({ id, claudeConfigDir: `/tmp/meridian-login-state-${id}` }))
const LOOPBACK = { incoming: { socket: { remoteAddress: "127.0.0.1" } } }

function fleet() {
  answers = { healthy: signedIn, "signed-out": { loggedIn: false }, offline: signedIn, flaky: signedIn, never: null }
  checks = { healthy: LIVE, "signed-out": LIVE, offline: TRANSPORT_FAILURE, flaky: GENERIC_FAILURE, never: NEVER }
  return createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles: PROFILES, defaultProfile: "healthy" }).app
}

type Listed = { id: string; loginState: string; loggedIn: boolean | null; authProvenance: string; email: string | null }

async function list(app: ReturnType<typeof fleet>): Promise<Record<string, Listed>> {
  const body = await (await app.fetch(new Request("http://localhost/profiles/list"))).json() as { profiles: Listed[] }
  return Object.fromEntries(body.profiles.map(p => [p.id, p]))
}

afterEach(() => resetActiveProfile())

describe("/profiles/list login state", () => {
  it("names each account's state, and the legacy boolean only where it is evidence", async () => {
    const byId = await list(fleet())

    expect(byId.healthy).toMatchObject({ loginState: "authenticated", loggedIn: true, authProvenance: "live" })
    expect(byId["signed-out"]).toMatchObject({ loginState: "needs_login", loggedIn: false, authProvenance: "live" })
    // The last account read stays on the card while the provider is out of reach.
    expect(byId.offline).toMatchObject({ loginState: "provider_unreachable", loggedIn: true, authProvenance: "cached", email: "a@example.com" })
    expect(byId.flaky).toMatchObject({ loginState: "unverified", loggedIn: true, authProvenance: "cached" })
    expect(byId.never).toMatchObject({ loginState: "unverified", loggedIn: null, authProvenance: "never" })
  })

  it("reads a remembered answer whose refresh is still pending as unverified", async () => {
    const app = fleet()
    checks.healthy = { ...LIVE, revalidating: true }

    expect((await list(app)).healthy).toMatchObject({ loginState: "unverified", loggedIn: true, authProvenance: "cached" })
  })

  it("reads an account it cannot verify as unreachable while the instance's egress is down", async () => {
    const app = fleet()
    const forced = await app.fetch(new Request("http://localhost/upstream-reachability", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ state: "unreachable", ttlMs: 60_000 }),
    }), LOOPBACK as never)
    expect(forced.status).toBe(200)
    try {
      const byId = await list(app)

      expect(byId.healthy!.loginState).toBe("authenticated")
      expect(byId["signed-out"]!.loginState).toBe("needs_login")
      expect(byId.offline!.loginState).toBe("provider_unreachable")
      expect(byId.flaky!.loginState).toBe("provider_unreachable")
      expect(byId.never).toMatchObject({ loginState: "provider_unreachable", loggedIn: null })
    } finally {
      await app.fetch(new Request("http://localhost/upstream-reachability", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ state: null }),
      }), LOOPBACK as never)
    }
  })

  it("does not refuse activation on a remembered negative answer the latest check could not confirm", async () => {
    const app = fleet()
    answers["was-out"] = { loggedIn: false }
    checks["was-out"] = TRANSPORT_FAILURE
    answers["was-out-generic"] = { loggedIn: false }
    checks["was-out-generic"] = GENERIC_FAILURE
    const activate = (profile: string) => app.fetch(new Request("http://localhost/profiles/active", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ profile }),
    }))
    const withCached = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, defaultProfile: "healthy", profiles: [
      ...PROFILES, { id: "was-out", claudeConfigDir: "/tmp/meridian-login-state-was-out" }, { id: "was-out-generic", claudeConfigDir: "/tmp/meridian-login-state-was-out-generic" },
    ] }).app
    const activateCached = (profile: string) => withCached.fetch(new Request("http://localhost/profiles/active", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ profile }),
    }))

    expect((await activateCached("was-out")).status).toBe(200)
    expect((await activateCached("was-out-generic")).status).toBe(200)
    expect((await activate("signed-out")).status).toBe(409)
  })

  it("/health reports the same state for the account it serves, and 503 only for a confirmed logout", async () => {
    const health = async (defaultProfile: string) => {
      fleet()
      answers["was-out"] = { loggedIn: false }
      checks["was-out"] = TRANSPORT_FAILURE
      answers["was-out-generic"] = { loggedIn: false }
      checks["was-out-generic"] = GENERIC_FAILURE
      const app = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, defaultProfile, profiles: [
        ...PROFILES, { id: "was-out", claudeConfigDir: "/tmp/meridian-login-state-was-out" }, { id: "was-out-generic", claudeConfigDir: "/tmp/meridian-login-state-was-out-generic" },
      ] }).app
      const res = await app.fetch(new Request("http://localhost/health"))
      return { status: res.status, body: await res.json() as { status: string; error?: string; auth?: { loggedIn: boolean | null; loginState: string } } }
    }

    expect(await health("healthy")).toMatchObject({ status: 200, body: { status: "healthy", auth: { loggedIn: true, loginState: "authenticated" } } })
    expect(await health("signed-out")).toMatchObject({ status: 503, body: { status: "unhealthy", auth: { loggedIn: false, loginState: "needs_login" } } })
    const unreachable = await health("was-out")
    expect(unreachable).toMatchObject({ status: 200, body: { status: "degraded", auth: { loggedIn: null, loginState: "provider_unreachable" } } })
    expect(unreachable.body.error).toContain("Cannot reach the provider")
    expect(await health("was-out-generic")).toMatchObject({ status: 200, body: { status: "degraded", error: "Could not verify auth status", auth: { loggedIn: null, loginState: "unverified" } } })
    // A remembered true keeps serving, as before, and says the check behind it failed.
    expect(await health("offline")).toMatchObject({ status: 200, body: { status: "healthy", auth: { loggedIn: true, loginState: "provider_unreachable" } } })
  })

  it("leaves activation as it was: only an explicit negative answer refuses", async () => {
    const app = fleet()
    const activate = (profile: string) => app.fetch(new Request("http://localhost/profiles/active", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ profile }),
    }))

    expect((await activate("offline")).status).toBe(200)
    expect((await activate("never")).status).toBe(200)
    const refused = await activate("signed-out")
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ code: "needs_login" })
  })
})
