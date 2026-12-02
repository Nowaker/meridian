import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { enableOrganizationLookup } from "../proxy/organizationName"
import { profileAddRouteFixture, TOKEN_RESPONSE } from "./profileAddRouteFixture"

describe("profile add routes", () => {
  const { app, configDir, openAddLink, post, profilesJson, startAdd, stubFetch, stubTokenEndpoint, stubOkToken } = profileAddRouteFixture()

  it("starts a creation and returns an authorize URL without the PKCE verifier", async () => {
    const res = await post("/profiles/add/start", { profile: "work" })
    expect(res.status).toBe(200)

    const raw = await res.text()
    expect(raw).not.toContain("codeVerifier")
    expect(raw).not.toContain("code_verifier")

    const body = JSON.parse(raw) as { addId: string; authorizeUrl: string; expiresAt: number; profile: string }
    expect(body.profile).toBe("work")
    expect(body.addId).toBeTruthy()
    expect(body.expiresAt).toBeGreaterThan(Date.now())
    expect((await openAddLink(body.authorizeUrl)).searchParams.get("code_challenge")).toBeTruthy()

    // Starting is not creating: nothing exists until a code comes back.
    expect(existsSync(join(configDir(), "profiles.json"))).toBe(false)
  })

  it("refuses to start on an instance that must not write credentials", async () => {
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    const res = await post("/profiles/add/start", { profile: "work" })
    expect(res.status).toBe(409)

    const body = await res.json() as { error: string; code: string }
    expect(body.code).toBe("credentials_readonly")
    expect(body.error).toContain("MERIDIAN_CREDENTIALS_READONLY")
    expect(body.error).toContain("meridian profile add work")
  })

  it("400s a name that would escape the profiles directory", async () => {
    const res = await post("/profiles/add/start", { profile: "../../etc" })
    expect(res.status).toBe(400)
    expect((await res.json() as { code: string }).code).toBe("invalid_profile_id")
  })

  it("409s an existing name and sends the user to the login button instead", async () => {
    const res = await post("/profiles/add/start", { profile: "personal" })
    expect(res.status).toBe(409)

    const body = await res.json() as { error: string; code: string }
    expect(body.code).toBe("profile_exists")
    expect(body.error).toContain("Log in from browser")
  })

  it("400s a missing name, malformed JSON, and a completion with no add id", async () => {
    expect((await post("/profiles/add/start", {})).status).toBe(400)

    const malformed = await app().fetch(new Request("http://localhost/profiles/add/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    }))
    expect(malformed.status).toBe(400)

    const noId = await post("/profiles/add/complete", { code: "abc123" })
    expect(noId.status).toBe(400)
    expect((await noId.json() as { code: string }).code).toBe("invalid_request")
  })

  it("410s an add id that was never issued", async () => {
    const res = await post("/profiles/add/complete", { addId: "made-up", code: "abc123" })
    expect(res.status).toBe(410)
    expect((await res.json() as { code: string }).code).toBe("expired_add")
  })

  it("creates the profile from a bare code", async () => {
    const { addId } = await startAdd("work")
    const requests = stubOkToken()

    const res = await post("/profiles/add/complete", { addId, code: "abc123" })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ success: true, profile: "work" })

    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ grant_type: "authorization_code", code: "abc123" })
    const saved = profilesJson()
    expect(saved).toHaveLength(1)
    const profile = saved[0]
    if (!profile?.claudeConfigDir) throw new Error("expected persisted credential directory")
    expect(profile.id).toBe("work")
    expect(profile.claudeConfigDir).not.toBe(join(configDir(), "profiles", "work"))
    expect(JSON.parse(readFileSync(join(profile.claudeConfigDir, ".credentials.json"), "utf-8")).claudeAiOauth.accessToken)
      .toBe("add-route-access-token")
  })

  it("reads the new profile's account with its own credential, never the first profile's", async () => {
    // This server's profile list is pinned (like MERIDIAN_PROFILES), so the
    // new profile is not in it and resolving it by id would fall back to
    // "personal". Its credential must not be used to read the new account.
    const personalDir = join(configDir(), "profiles", "personal")
    writeFileSync(join(personalDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
      accessToken: "personal-access-token", refreshToken: "personal-refresh",
      expiresAt: Date.now() + 3_600_000, scopes: ["user:inference", "user:profile"], subscriptionType: "max",
    } }))
    const profile = "work-account"
    const { addId } = await startAdd(profile)
    const accountRead = Promise.withResolvers<string | null>()
    const oauthReads: Array<string | null> = []
    const unexpectedRequests: string[] = []
    stubFetch(async (input, init) => {
      const url = String(input)
      const bearer = new Headers(init?.headers).get("authorization")
      switch (url) {
        case "https://platform.claude.com/v1/oauth/token":
          return Response.json(TOKEN_RESPONSE)
        case "https://api.anthropic.com/api/oauth/profile":
          oauthReads.push(bearer)
          // The exchange also calls this endpoint, before the profile exists.
          if (existsSync(join(configDir(), "profiles.json")) && profilesJson().some(entry => entry.id === profile)) {
            accountRead.resolve(bearer)
          }
          return Response.json({ organization: { name: "Work account", organization_type: "claude_max", rate_limit_tier: "default_claude_max_5x" } })
        case "https://api.anthropic.com/api/oauth/usage?cedar_ember=1":
          oauthReads.push(bearer)
          return Response.json({ five_hour: { utilization: 0 } })
        default:
          unexpectedRequests.push(url)
          throw new Error(`Unexpected profile-add request: ${url}`)
      }
    })

    enableOrganizationLookup()
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      const res = await post("/profiles/add/complete", { addId, code: "abc123" })
      expect(res.status).toBe(200)
      const missingAccountRead = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("No account lookup after profile publication")), 2_000)
      })
      const expectedBearer = `Bearer ${TOKEN_RESPONSE.access_token}`
      expect(await Promise.race([accountRead.promise, missingAccountRead])).toBe(expectedBearer)
      expect(oauthReads.every(header => header === expectedBearer)).toBe(true)
      expect(unexpectedRequests).toEqual([])
    } finally {
      clearTimeout(deadline)
    }
  })

  it("creates the profile from the pasted callback URL", async () => {
    const { addId, state } = await startAdd("work")
    const exchangeStarted = Promise.withResolvers<void>()
    const tokenReply = Promise.withResolvers<Response>()
    const requests = stubTokenEndpoint(() => {
      exchangeStarted.resolve()
      return tokenReply.promise
    })
    // Exercise real file publication without coupling this route test to
    // the host's disk flush latency. Snapshot durability is tested separately.
    const sync = spyOn(fs, "fsyncSync").mockImplementation(() => undefined)
    try {
      const completion = post("/profiles/add/complete", {
        addId,
        code: `https://platform.claude.com/oauth/code/callback?code=url-code&state=${state}`,
      })
      let response: Response
      try {
        await Promise.race([exchangeStarted.promise, Promise.resolve(completion).then(res => {
          throw new Error(`Profile add returned HTTP ${res.status} without exchanging the pasted code`)
        })])
        expect(requests).toEqual([expect.objectContaining({ code: "url-code", state })])
        expect(existsSync(join(configDir(), "profiles.json"))).toBe(false)
      } finally {
        tokenReply.resolve(Response.json(TOKEN_RESPONSE))
        response = await completion
      }
      expect(response.status).toBe(200)
      expect(profilesJson().map(p => p.id)).toEqual(["work"])
    } finally {
      sync.mockRestore()
    }
  })

  it("410s a replayed completion", async () => {
    const { addId } = await startAdd("work")
    const requests = stubOkToken()

    expect((await post("/profiles/add/complete", { addId, code: "abc123" })).status).toBe(200)
    expect((await post("/profiles/add/complete", { addId, code: "abc123" })).status).toBe(410)
    expect(requests).toHaveLength(1)
    expect(profilesJson()).toHaveLength(1)
  })

  it("400s a state that does not match, and never contacts the token endpoint", async () => {
    const { addId } = await startAdd("work")
    const requests = stubTokenEndpoint(() => new Response("{}", { status: 200 }))

    const res = await post("/profiles/add/complete", {
      addId,
      code: "https://platform.claude.com/oauth/code/callback?code=abc123&state=someone-elses-state",
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: "state_mismatch", retryable: true })
    expect(requests).toHaveLength(0)
    expect(existsSync(join(configDir(), "profiles.json"))).toBe(false)

    // Nothing reached Anthropic, so the sign-in is still open for the right paste.
    const retry = await post("/profiles/add/complete", { addId, code: "abc123" })
    expect(retry.status).not.toBe(410)
  })

  it("502s an upstream rejection, leaves no profile, and does not leak the error body", async () => {
    const { addId } = await startAdd("work")
    stubTokenEndpoint(() => new Response(
      JSON.stringify({ error: "invalid_grant", error_description: "code already redeemed" }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    ))

    const res = await post("/profiles/add/complete", { addId, code: "stale-code" })
    expect(res.status).toBe(502)
    const raw = await res.text()
    expect(raw).toContain("exchange_failed")
    expect(raw).not.toContain("retryable")
    expect(raw).not.toContain("invalid_grant")
    expect(raw).not.toContain("already redeemed")
    expect(existsSync(join(configDir(), "profiles.json"))).toBe(false)
  })

  // Both routes sit under the /profiles/* prefix, so they inherit requireAuth
  // rather than needing their own registration — asserted rather than assumed.
  it("requires the API key on both routes when one is configured", async () => {
    process.env.MERIDIAN_API_KEY = "secret-key"

    expect((await post("/profiles/add/start", { profile: "work" })).status).toBe(401)
    expect((await post("/profiles/add/complete", { addId: "x", code: "y" })).status).toBe(401)

    const authorized = await post("/profiles/add/start", { profile: "work" }, { "x-api-key": "secret-key" })
    expect(authorized.status).toBe(200)
  })

  it("serves an Add profile affordance on the profiles page", async () => {
    const res = await app().fetch(new Request("http://localhost/profiles"))
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain("Add a profile")
    expect(html).toContain("/profiles/add/start")
    expect(html).toContain("/profiles/add/complete")
  })
})
