import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rememberOrganization } from "../proxy/organizationName"
import { resetPendingLogins } from "../proxy/profileLogin"
import { resetDiskProfileDiscovery } from "../proxy/profiles"
import { createProxyServer } from "../proxy/server"
import { createPlatformCredentialStore, stopBackgroundRefresh } from "../proxy/tokenRefresh"

const TOKEN_RESPONSE = {
  access_token: "route-access-token",
  refresh_token: "route-refresh-token",
  expires_in: 3600,
}
const RENEWAL_IDENTITY = {
  accountUuid: "11111111-1111-4111-8111-111111111111",
  organizationUuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  name: "Personal fixture",
  email: null,
} as const

function verifiedProfileResponse(init?: RequestInit): Response {
  if (new Headers(init?.headers).get("authorization") !== `Bearer ${TOKEN_RESPONSE.access_token}`) {
    return new Response(null, { status: 401 })
  }
  return Response.json({
    account: { uuid: RENEWAL_IDENTITY.accountUuid },
    organization: {
      uuid: RENEWAL_IDENTITY.organizationUuid,
      name: RENEWAL_IDENTITY.name,
      organization_type: "claude_max",
      rate_limit_tier: "default_claude_max_5x",
    },
  })
}

// Credential writes are Keychain-backed on darwin; the paths that actually
// persist are Linux/Windows only here, as in profile-token-refresh-route.test.ts.
const skipOnDarwin = process.platform === "darwin"

describe("profile login routes", () => {
  let originalFetch: typeof globalThis.fetch
  let tempDir: string
  let previousMeridianConfig: string | undefined
  let previousAllowedHosts: string | undefined
  let app: ReturnType<typeof createProxyServer>["app"]

  function seedPersonalRenewal(): void {
    const claudeConfigDir = join(tempDir, "personal")
    const accessToken = "route-prior-access-token"
    const expiresAt = Date.now() - 60_000
    writeFileSync(join(claudeConfigDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
      accessToken, refreshToken: "route-prior-refresh-token", expiresAt,
    } }), { mode: 0o600 })
    rememberOrganization("personal", RENEWAL_IDENTITY, expiresAt, {
      storeKey: createPlatformCredentialStore({ claudeConfigDir }).refreshKey,
      accessToken,
    })
  }

  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return app.fetch(new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }))
  }

  function get(path: string, headers: Record<string, string> = {}) {
    return app.fetch(new Request(`http://localhost${path}`, { headers }))
  }

  function signInFence(method: "GET" | "POST" | "DELETE" = "GET", body?: unknown, headers?: RequestInit["headers"], peer = "127.0.0.1") {
    return app.fetch(new Request("http://localhost/drain/sign-ins", {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    }), { incoming: { socket: { remoteAddress: peer } } })
  }

  async function followLoginLink(link: string): Promise<URL> {
    expect(new URL(link).origin).toBe("http://localhost")
    const relay = await app.fetch(new Request(link, { method: "POST" }))
    expect(relay.status).toBe(303)
    expect(relay.headers.get("cache-control")).toBe("no-store")
    const location = relay.headers.get("location")
    if (!location) throw new Error("Expected Claude authorization redirect")
    return new URL(location)
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch
    tempDir = mkdtempSync(join(tmpdir(), "meridian-login-route-"))
    previousMeridianConfig = process.env.MERIDIAN_CONFIG_DIR
    process.env.MERIDIAN_CONFIG_DIR = join(tempDir, "meridian")
    previousAllowedHosts = process.env.MERIDIAN_ALLOWED_HOSTS
    process.env.MERIDIAN_ALLOWED_HOSTS = "meridian.example.com, .ts.nowaker.net"
    mkdirSync(join(tempDir, "personal"), { recursive: true })
    resetPendingLogins()
    // The server is built with an explicit profile list; keep disk discovery
    // out of it so an earlier file in the same process cannot merge the host's
    // real profiles.json into these assertions.
    resetDiskProfileDiscovery()
    delete process.env.MERIDIAN_CREDENTIALS_READONLY
    delete process.env.MERIDIAN_API_KEY

    app = createProxyServer({
      port: 0,
      host: "127.0.0.1",
      profiles: [
        { id: "personal", claudeConfigDir: join(tempDir, "personal") },
        { id: "direct", type: "api", apiKey: "sk-ant-api-test" },
      ],
      defaultProfile: "personal",
      silent: true,
    }).app
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    stopBackgroundRefresh()
    resetPendingLogins()
    delete process.env.MERIDIAN_CREDENTIALS_READONLY
    delete process.env.MERIDIAN_API_KEY
    if (previousMeridianConfig === undefined) delete process.env.MERIDIAN_CONFIG_DIR
    else process.env.MERIDIAN_CONFIG_DIR = previousMeridianConfig
    if (previousAllowedHosts === undefined) delete process.env.MERIDIAN_ALLOWED_HOSTS
    else process.env.MERIDIAN_ALLOWED_HOSTS = previousAllowedHosts
    rmSync(tempDir, { recursive: true, force: true })
  })

  function stubTokenEndpoint(makeResponse: () => Response | Promise<Response>) {
    const requests: Array<Record<string, unknown>> = []
    globalThis.fetch = Object.assign(
      async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(_input) === "https://api.anthropic.com/api/oauth/profile") {
          return verifiedProfileResponse(init)
        }
        expect(String(_input)).toBe("https://platform.claude.com/v1/oauth/token")
        requests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>)
        return makeResponse()
      },
      { preconnect: originalFetch.preconnect },
    )
    return requests
  }

  it("starts a login and returns an authorize URL without the PKCE verifier", async () => {
    const res = await post("/profiles/login/start", { profile: "personal" })
    expect(res.status).toBe(200)

    const raw = await res.text()
    expect(raw).not.toContain("codeVerifier")
    expect(raw).not.toContain("code_verifier")

    const body = JSON.parse(raw) as { loginId: string; authorizeUrl: string; expiresAt: number; profile: string }
    expect(body.profile).toBe("personal")
    expect(body.loginId).toBeTruthy()
    expect(body.expiresAt).toBeGreaterThan(Date.now())
    const providerUrl = await followLoginLink(body.authorizeUrl)
    expect(providerUrl.searchParams.get("code_challenge")).toBeTruthy()
    expect(providerUrl.searchParams.has("code_verifier")).toBe(false)
  })

  it("claims and releases only the owner's non-renewable sign-in fence, separately from generation drain", async () => {
    const at = Date.now()
    const clock = spyOn(Date, "now").mockReturnValue(at)
    try {
      const fenceId = randomUUID()
      const otherId = randomUUID()
      process.env.MERIDIAN_API_KEY = "operator-fixture"
      const headers = { "x-api-key": "operator-fixture" }
      for (const method of ["GET", "POST", "DELETE"] as const) {
        const body = method === "GET" ? undefined : { fenceId }
        expect((await signInFence(method, body)).status).toBe(401)
        expect((await signInFence(method, body, { ...headers, origin: "http://localhost" })).status).toBe(403)
        expect((await signInFence(method, body, { ...headers, "x-forwarded-for": "127.0.0.1" })).status).toBe(403)
        expect((await signInFence(method, body, headers, "192.0.2.5")).status).toBe(403)
      }
      expect((await signInFence("POST", { fenceId: "not-a-uuid" }, headers)).status).toBe(400)
      const acquired = await signInFence("POST", { fenceId }, headers)
      expect(acquired.status).toBe(200)
      expect(acquired.headers.get("cache-control")).toBe("no-store")
      const expiresAt = at + 16 * 60_000
      expect(await acquired.json()).toEqual({ activeSignIns: 0, earliestExpiryAt: null, fence: { id: fenceId, expiresAt } })
      clock.mockReturnValue(expiresAt - 1)
      expect(await (await signInFence("POST", { fenceId }, headers)).json()).toMatchObject({ fence: { id: fenceId, expiresAt } })
      expect((await signInFence("POST", { fenceId: otherId }, headers)).status).toBe(409)
      expect((await signInFence("DELETE", { fenceId: otherId }, headers)).status).toBe(409)
      expect((await signInFence("DELETE", { fenceId, extra: true }, headers)).status).toBe(400)
      const peer = { incoming: { socket: { remoteAddress: "127.0.0.1" } } }
      const inflight = await app.fetch(new Request("http://localhost/inflight"), peer)
      expect(await inflight.json()).toMatchObject({ draining: false })
      expect((await app.fetch(new Request("http://localhost/drain", { method: "DELETE", headers }), peer)).status).toBe(200)
      expect(await (await signInFence("GET", undefined, headers)).json()).toMatchObject({ fence: { id: fenceId, expiresAt } })
      clock.mockReturnValue(expiresAt)
      expect(await (await signInFence("GET", undefined, headers)).json()).toMatchObject({ fence: null })
      expect((await signInFence("POST", { fenceId: otherId }, headers)).status).toBe(200)
      expect(await (await signInFence("DELETE", { fenceId: otherId }, headers)).json()).toEqual({ activeSignIns: 0, earliestExpiryAt: null, fence: null })
    } finally {
      clock.mockRestore()
    }
  })

  it("ignores minted and polled Claude links until one is opened; the other variant shares its claim", async () => {
    const started = await post("/profiles/login/start", { profile: "personal" }, { host: "127.0.0.1:3457" })
    const active = await started.json() as { loginId: string; pasteAuthorizeUrl: string; loopbackAuthorizeUrl: string; expiresAt: number }
    const draft = await (await post("/profiles/login/start", { profile: "personal" })).json() as { authorizeUrl: string }
    expect((await get(`/profiles/login/status?loginId=${active.loginId}`)).status).toBe(200)
    const preview = await app.fetch(new Request(active.pasteAuthorizeUrl))
    expect(preview.status).toBe(200)
    expect(preview.headers.get("location")).toBeNull()
    expect((await app.fetch(new Request(active.pasteAuthorizeUrl, { method: "POST", headers: { origin: "https://foreign.example" } }))).status).toBe(403)
    expect(await (await signInFence()).json()).toEqual({ activeSignIns: 0, earliestExpiryAt: null, fence: null })

    await followLoginLink(active.pasteAuthorizeUrl)
    const fenceId = randomUUID()
    expect(await (await signInFence("POST", { fenceId })).json()).toMatchObject({ activeSignIns: 1, earliestExpiryAt: active.expiresAt })
    const redirect = await followLoginLink(active.loopbackAuthorizeUrl)
    expect(new URL(redirect).searchParams.get("redirect_uri")).toBe("http://localhost:3457/callback")
    expect((await app.fetch(new Request(draft.authorizeUrl, { method: "POST" }))).status).toBe(409)
    const declined = new URL("/callback", "http://localhost")
    declined.searchParams.set("state", redirect.searchParams.get("state") ?? "")
    declined.searchParams.set("error", "access_denied")
    expect((await app.fetch(new Request(declined.toString()))).status).toBe(400)
    expect(await (await signInFence()).json()).toMatchObject({ activeSignIns: 0, earliestExpiryAt: null })
    const stale = await app.fetch(new Request(active.pasteAuthorizeUrl))
    expect(stale.status).toBe(410)
    expect(await stale.text()).toContain("Profiles")
  })

  it("claims a valid paste before exchange and does not release an active exchange at its waiting TTL", async () => {
    const at = Date.now()
    const clock = spyOn(Date, "now").mockReturnValue(at)
    const entered = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<Response>()
    let completing: ReturnType<typeof post> | undefined
    try {
      const { loginId, expiresAt } = await (await post("/profiles/login/start", { profile: "personal" })).json() as { loginId: string; expiresAt: number }
      const { loginId: draft } = await (await post("/profiles/login/start", { profile: "personal" })).json() as { loginId: string }
      const requests = stubTokenEndpoint(() => { entered.resolve(); return reply.promise })
      clock.mockReturnValue(expiresAt - 1)
      completing = post("/profiles/login/complete", { loginId, code: "synthetic-paste" })
      await Promise.race([entered.promise, Promise.resolve(completing).then(() => { throw new Error("Paste did not reach the mock exchange") })])
      clock.mockReturnValue(expiresAt)
      const { loginId: fresh } = await (await post("/profiles/login/start", { profile: "personal" })).json() as { loginId: string }
      const fence = await signInFence("POST", { fenceId: randomUUID() })
      expect(await fence.json()).toMatchObject({ activeSignIns: 1 })
      expect((await post("/profiles/login/complete", { loginId: fresh, code: "fenced-paste" })).status).toBe(409)
      expect((await get(`/profiles/login/status?loginId=${draft}`)).status).toBe(410)
      expect(requests).toHaveLength(1)
      reply.resolve(new Response(null, { status: 400 }))
      expect((await completing).status).toBe(502)
      expect(await (await signInFence()).json()).toMatchObject({ activeSignIns: 0, earliestExpiryAt: null })
    } finally {
      reply.resolve(new Response(null, { status: 400 }))
      await completing
      clock.mockRestore()
    }
  })

  it("expires an abandoned active link at the original login deadline and tells a returning browser to start again", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(Date.now())
    try {
      const response = await post("/profiles/login/start", { profile: "personal" }, { host: "localhost:3456" })
      const { loginId, authorizeUrl, expiresAt } = await response.json() as { loginId: string; authorizeUrl: string; expiresAt: number }
      const redirect = await followLoginLink(authorizeUrl)
      expect(await (await signInFence("POST", { fenceId: randomUUID() })).json()).toMatchObject({ activeSignIns: 1, earliestExpiryAt: expiresAt })
      clock.mockReturnValue(expiresAt)
      expect(await (await signInFence()).json()).toMatchObject({ activeSignIns: 0, earliestExpiryAt: null })

      const state = redirect.searchParams.get("state") ?? ""
      for (const stale of [
        await app.fetch(new Request(authorizeUrl, { method: "POST" })),
        await get(`/profiles/login/status?loginId=${loginId}`),
        await post("/profiles/login/complete", { loginId, code: "expired-code" }),
        await get(`/callback?state=${encodeURIComponent(state)}&code=expired-code`),
      ]) {
        expect(stale.status).toBe(410)
        expect(await stale.text()).toContain("Profiles")
      }
    } finally {
      clock.mockRestore()
    }
  })

  it("rejects malformed OAuth request shapes without entering the login flow", async () => {
    for (const route of ["/profiles/login/start", "/profiles/add/start", "/profiles/login/complete", "/profiles/add/complete"]) {
      for (const body of [null, [], { profile: 123, loginId: 123, addId: 123, code: 123 }]) {
        expect((await post(route, body)).status).toBe(400)
      }
    }
  })

  it("refuses to start on an instance that must not write credentials", async () => {
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    const res = await post("/profiles/login/start", { profile: "personal" })
    expect(res.status).toBe(409)

    const body = await res.json() as { error: string; code: string }
    expect(body.code).toBe("credentials_readonly")
    expect(body.error).toContain("MERIDIAN_CREDENTIALS_READONLY")
    expect(body.error).toContain("meridian profile login personal")
  })

  it("404s an unknown profile and 400s a profile type with no OAuth flow", async () => {
    const unknown = await post("/profiles/login/start", { profile: "ghost" })
    expect(unknown.status).toBe(404)
    expect((await unknown.json() as { code: string }).code).toBe("unknown_profile")

    const apiProfile = await post("/profiles/login/start", { profile: "direct" })
    expect(apiProfile.status).toBe(400)
    expect((await apiProfile.json() as { code: string }).code).toBe("unsupported_profile_type")
  })

  it("400s a missing profile, malformed JSON, and a completion with no login id", async () => {
    expect((await post("/profiles/login/start", {})).status).toBe(400)

    const malformed = await app.fetch(new Request("http://localhost/profiles/login/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    }))
    expect(malformed.status).toBe(400)

    const noId = await post("/profiles/login/complete", { code: "abc123" })
    expect(noId.status).toBe(400)
    expect((await noId.json() as { code: string }).code).toBe("invalid_request")
  })

  it("410s a login id that was never issued", async () => {
    const res = await post("/profiles/login/complete", { loginId: "made-up", code: "abc123" })
    expect(res.status).toBe(410)
    expect((await res.json() as { code: string }).code).toBe("expired_login")
  })

  it.skipIf(skipOnDarwin)("completes a login from a bare code and writes the profile's credentials", async () => {
    seedPersonalRenewal()
    const started = await post("/profiles/login/start", { profile: "personal" })
    const { loginId } = await started.json() as { loginId: string }

    const requests = stubTokenEndpoint(() => new Response(JSON.stringify(TOKEN_RESPONSE), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }))

    const res = await post("/profiles/login/complete", { loginId, code: "abc123" })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ success: true, profile: "personal" })

    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ grant_type: "authorization_code", code: "abc123" })
    expect(JSON.parse(readFileSync(join(tempDir, "personal", ".credentials.json"), "utf-8")).claudeAiOauth.accessToken)
      .toBe("route-access-token")
  })

  it.skipIf(skipOnDarwin)("completes a login from the pasted callback URL", async () => {
    seedPersonalRenewal()
    const started = await post("/profiles/login/start", { profile: "personal" })
    const { loginId, authorizeUrl } = await started.json() as { loginId: string; authorizeUrl: string }
    const state = (await followLoginLink(authorizeUrl)).searchParams.get("state")

    stubTokenEndpoint(() => new Response(JSON.stringify(TOKEN_RESPONSE), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }))

    const res = await post("/profiles/login/complete", {
      loginId,
      code: `https://platform.claude.com/oauth/code/callback?code=url-code&state=${state}`,
    })
    expect(res.status).toBe(200)
    expect(JSON.parse(readFileSync(join(tempDir, "personal", ".credentials.json"), "utf-8")).claudeAiOauth.accessToken)
      .toBe("route-access-token")
  })

  it.skipIf(skipOnDarwin)("reports the profile as updating from the completed sign-in until its facts are re-read", async () => {
    seedPersonalRenewal()
    const started = await post("/profiles/login/start", { profile: "personal" })
    const { loginId } = await started.json() as { loginId: string }

    // The usage read the sign-in triggers is held until the test lets it go.
    let releaseUsage!: () => void
    const usageHeld = new Promise<void>(resolve => { releaseUsage = resolve })
    let usageAsked = false
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input)
        if (url === "https://api.anthropic.com/api/oauth/profile") return verifiedProfileResponse(init)
        if (new URL(url).origin + new URL(url).pathname === "https://api.anthropic.com/api/oauth/usage") {
          usageAsked = true
          await usageHeld
          return Response.json({ five_hour: { utilization: 10, resets_at: null } })
        }
        return Response.json(TOKEN_RESPONSE)
      },
      { preconnect: originalFetch.preconnect },
    )

    const factsRefreshOf = async (id: string) => {
      const list = await (await get("/profiles/list")).json() as { profiles: Array<{ id: string; factsRefresh: unknown }> }
      return list.profiles.find(p => p.id === id)!.factsRefresh
    }

    expect(await factsRefreshOf("personal")).toBeNull()
    expect((await post("/profiles/login/complete", { loginId, code: "abc123" })).status).toBe(200)
    // Set before the route answered: no poll can see the profile in between.
    expect(await factsRefreshOf("personal")).toMatchObject({ state: "updating" })
    expect(await factsRefreshOf("direct")).toBeNull()

    for (let i = 0; i < 50 && !usageAsked; i++) await Bun.sleep(10)
    expect(usageAsked).toBe(true)
    releaseUsage()
    let after: unknown = "pending"
    for (let i = 0; i < 100 && after !== null; i++) {
      await Bun.sleep(20)
      after = await factsRefreshOf("personal")
    }
    expect(after).toBeNull()
  })

  it.skipIf(skipOnDarwin)("410s a replayed completion", async () => {
    seedPersonalRenewal()
    const started = await post("/profiles/login/start", { profile: "personal" })
    const { loginId } = await started.json() as { loginId: string }

    const requests = stubTokenEndpoint(() => new Response(JSON.stringify(TOKEN_RESPONSE), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }))

    expect((await post("/profiles/login/complete", { loginId, code: "abc123" })).status).toBe(200)
    expect((await post("/profiles/login/complete", { loginId, code: "abc123" })).status).toBe(410)
    expect(requests).toHaveLength(1)
  })

  it("400s a state that does not match, and never contacts the token endpoint", async () => {
    const started = await post("/profiles/login/start", { profile: "personal" })
    const { loginId } = await started.json() as { loginId: string }

    const requests = stubTokenEndpoint(() => new Response("{}", { status: 200 }))

    const res = await post("/profiles/login/complete", {
      loginId,
      code: "https://platform.claude.com/oauth/code/callback?code=abc123&state=someone-elses-state",
    })
    expect(res.status).toBe(400)
    // `retryable` is what tells the page to keep its paste box open rather than
    // sending the user back through sign-in.
    expect(await res.json()).toMatchObject({ code: "state_mismatch", retryable: true })
    expect(requests).toHaveLength(0)
    expect(existsSync(join(tempDir, "personal", ".credentials.json"))).toBe(false)

    // Nothing reached Anthropic, so the login is still open for the right paste.
    const retry = await post("/profiles/login/complete", { loginId, code: "abc123" })
    expect(retry.status).not.toBe(410)
  })

  it("502s an upstream rejection without leaking the token endpoint's body", async () => {
    const started = await post("/profiles/login/start", { profile: "personal" })
    const { loginId } = await started.json() as { loginId: string }

    stubTokenEndpoint(() => new Response(
      JSON.stringify({ error: "invalid_grant", error_description: "code already redeemed" }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    ))

    const res = await post("/profiles/login/complete", { loginId, code: "stale-code" })
    expect(res.status).toBe(502)
    const raw = await res.text()
    expect(raw).toContain("exchange_failed")
    expect(raw).not.toContain("retryable")
    expect(raw).not.toContain("invalid_grant")
    expect(raw).not.toContain("already redeemed")
  })

  // The three /profiles/* routes inherit requireAuth from the prefix rather
  // than registering it themselves — asserted rather than assumed. /callback
  // deliberately does not; see the next test.
  it("requires the API key on the profile-scoped routes when one is configured", async () => {
    process.env.MERIDIAN_API_KEY = "secret-key"

    expect((await post("/profiles/login/start", { profile: "personal" })).status).toBe(401)
    expect((await post("/profiles/login/complete", { loginId: "x", code: "y" })).status).toBe(401)
    expect((await get("/profiles/login/status?loginId=x")).status).toBe(401)

    const authorized = await post("/profiles/login/start", { profile: "personal" }, { "x-api-key": "secret-key" })
    expect(authorized.status).toBe(200)
  })

  it("leaves /callback reachable without the API key, because Anthropic's redirect carries none", async () => {
    process.env.MERIDIAN_API_KEY = "secret-key"

    const res = await get("/callback?state=nothing-is-waiting&code=x")
    // Refused on its merits (no such login), NOT on auth.
    expect(res.status).toBe(410)
    expect(res.headers.get("content-type")).toContain("text/html")
  })

  describe("browser redirect flow", () => {
    it("offers a loopback redirect to a browser on this host, and a paste to any other", async () => {
      const local = await post("/profiles/login/start", { profile: "personal" }, { host: "127.0.0.1:3457" })
      const localBody = await local.json() as { mode: string; authorizeUrl: string; pasteAuthorizeUrl: string }
      expect(localBody.mode).toBe("redirect")
      expect((await followLoginLink(localBody.authorizeUrl)).searchParams.get("redirect_uri")).toBe("http://localhost:3457/callback")
      expect((await followLoginLink(localBody.pasteAuthorizeUrl)).searchParams.get("redirect_uri"))
        .toBe("https://platform.claude.com/oauth/code/callback")

      const remote = await post("/profiles/login/start", { profile: "personal" }, { host: "meridian.example.com" })
      const remoteBody = await remote.json() as { mode: string; authorizeUrl: string; pasteAuthorizeUrl: string }
      expect(remoteBody.mode).toBe("paste")
      expect(remoteBody.authorizeUrl).toBe(remoteBody.pasteAuthorizeUrl)
    })

    it.skipIf(skipOnDarwin)("completes a login presented by a client that never initiated it", async () => {
      seedPersonalRenewal()
      // The point of putting a real URL in an href: the sign-in can be finished
      // in an incognito window, or another browser entirely, which shares no
      // cookies, no storage and no script with the page that started it. That
      // works only because the verifier and `state` are held server-side and
      // keyed by `state` alone — so this pins it.
      const started = await post("/profiles/login/start", { profile: "personal" }, {
        host: "127.0.0.1:3457",
        cookie: "meridian-ui=originating-browser",
        "user-agent": "OriginatingBrowser/1.0",
      })
      const { loginId, loopbackAuthorizeUrl } = await started.json() as {
        loginId: string
        loopbackAuthorizeUrl: string
      }
      const state = (await followLoginLink(loopbackAuthorizeUrl)).searchParams.get("state") ?? ""

      const requests = stubTokenEndpoint(() => new Response(JSON.stringify(TOKEN_RESPONSE), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }))

      const res = await app.fetch(new Request(`http://localhost/callback?state=${state}&code=from-another-browser`, {
        headers: { "user-agent": "PrivateWindow/2.0", host: "127.0.0.1:3457" },
      }))
      expect(res.status).toBe(200)
      expect(requests).toHaveLength(1)
      expect(JSON.parse(readFileSync(join(tempDir, "personal", ".credentials.json"), "utf-8")).claudeAiOauth.accessToken)
        .toBe(TOKEN_RESPONSE.access_token)

      // …and the page that started it learns the outcome, having done nothing.
      const status = await get(`/profiles/login/status?loginId=${loginId}`)
      expect(await status.json()).toMatchObject({ status: "completed", profileId: "personal" })
    })

    it("hands a browser under another name the loopback candidate and a probe for it", async () => {
      // A configured port is what makes the candidate expressible; the other
      // tests run on port 0, where there is no address to offer.
      const ported = createProxyServer({
        port: 3999,
        host: "127.0.0.1",
        profiles: [{ id: "personal", claudeConfigDir: join(tempDir, "personal") }],
        defaultProfile: "personal",
        silent: true,
      }).app

      const res = await ported.fetch(new Request("http://localhost/profiles/login/start", {
        method: "POST",
        headers: { "Content-Type": "application/json", host: "meridian-dev.desktop.ts.nowaker.net" },
        body: JSON.stringify({ profile: "personal" }),
      }))
      const body = await res.json() as {
        mode: string
        loginId: string
        authorizeUrl: string
        pasteAuthorizeUrl: string
        loopbackAuthorizeUrl?: string
        loopbackProbeUrl?: string
      }

      expect(body.mode).toBe("paste")
      expect(body.authorizeUrl).toBe(body.pasteAuthorizeUrl)
      const relay = await ported.fetch(new Request(body.loopbackAuthorizeUrl ?? "", { method: "POST" }))
      expect(relay.status).toBe(303)
      expect(new URL(relay.headers.get("location") ?? "").searchParams.get("redirect_uri"))
        .toBe("http://localhost:3999/callback")
      // The probe is this login's own status URL on the loopback origin, so a
      // 200 from it proves the responder is this very instance.
      expect(body.loopbackProbeUrl)
        .toBe(`http://localhost:3999/profiles/login/status?loginId=${encodeURIComponent(body.loginId)}`)
    })

    it.skipIf(skipOnDarwin)("completes the login when Claude redirects back, and says so on the page", async () => {
      seedPersonalRenewal()
      const started = await post("/profiles/login/start", { profile: "personal" }, { host: "127.0.0.1:3457" })
      const { loginId, authorizeUrl } = await started.json() as { loginId: string; authorizeUrl: string }
      const state = (await followLoginLink(authorizeUrl)).searchParams.get("state") ?? ""

      const requests = stubTokenEndpoint(() => new Response(JSON.stringify(TOKEN_RESPONSE), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }))

      const res = await get(`/callback?code=redirect-code&state=${encodeURIComponent(state)}`)
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain("Signed in")
      expect(html).toContain("personal")
      // The one-time code must not survive into the rendered page.
      expect(html).not.toContain("redirect-code")

      expect(requests[0]).toMatchObject({ redirect_uri: "http://localhost:3457/callback" })
      expect(JSON.parse(readFileSync(join(tempDir, "personal", ".credentials.json"), "utf-8")).claudeAiOauth.accessToken)
        .toBe("route-access-token")

      const status = await get(`/profiles/login/status?loginId=${encodeURIComponent(loginId)}`)
      expect(status.status).toBe(200)
      expect(await status.json()).toEqual({ status: "completed", profileId: "personal" })
    })

    it("renders an error page, not a success one, when the redirect brings a refusal", async () => {
      const started = await post("/profiles/login/start", { profile: "personal" }, { host: "127.0.0.1:3457" })
      const { loginId, authorizeUrl } = await started.json() as { loginId: string; authorizeUrl: string }
      const state = (await followLoginLink(authorizeUrl)).searchParams.get("state") ?? ""

      const requests = stubTokenEndpoint(() => new Response("{}", { status: 200 }))
      const res = await get(`/callback?error=access_denied&state=${encodeURIComponent(state)}`)

      expect(res.status).toBe(400)
      expect(await res.text()).toContain("Login failed")
      expect(requests).toHaveLength(0)

      const status = await get(`/profiles/login/status?loginId=${encodeURIComponent(loginId)}`)
      expect(await status.json()).toMatchObject({ status: "failed", code: "login_denied" })
    })

    it("reports a login still waiting, and 410s a status nobody is holding", async () => {
      const started = await post("/profiles/login/start", { profile: "personal" }, { host: "127.0.0.1:3457" })
      const { loginId } = await started.json() as { loginId: string }

      const waiting = await get(`/profiles/login/status?loginId=${encodeURIComponent(loginId)}`)
      expect(await waiting.json()).toEqual({ status: "waiting", profileId: "personal" })

      const unknown = await get("/profiles/login/status?loginId=made-up")
      expect(unknown.status).toBe(410)
      expect((await unknown.json() as { code: string }).code).toBe("expired_login")

      const missingParam = await get("/profiles/login/status")
      expect(missingParam.status).toBe(400)
      expect((await missingParam.json() as { code: string }).code).toBe("invalid_request")
    })
  })
})
