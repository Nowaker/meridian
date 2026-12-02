import { afterEach, beforeEach, expect, spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as models from "../proxy/models"
import { resetOrganizationLookupForTesting } from "../proxy/organizationName"
import { resetPendingAdds } from "../proxy/profileAdd"
import { ProfileFactsRefresh } from "../proxy/profileFactsRefresh"
import type { ProfileConfig } from "../proxy/profiles"
import { createProxyServer } from "../proxy/server"
import { setCredentialStorePlatformForTests, stopBackgroundRefresh } from "../proxy/tokenRefresh"

export const TOKEN_RESPONSE = {
  access_token: "add-route-access-token",
  refresh_token: "add-route-refresh-token",
  expires_in: 3600,
} as const

export function profileAddRouteFixture() {
  let originalFetch: typeof globalThis.fetch
  let configDir: string
  let savedConfigDir: string | undefined
  let app: ReturnType<typeof createProxyServer>["app"]
  let restore: () => void
  const factsRefreshes: Promise<void>[] = []

  beforeEach(() => {
    originalFetch = globalThis.fetch
    savedConfigDir = process.env.MERIDIAN_CONFIG_DIR
    configDir = mkdtempSync(join(tmpdir(), "meridian-add-route-"))
    process.env.MERIDIAN_CONFIG_DIR = configDir
    mkdirSync(join(configDir, "profiles", "personal"), { recursive: true })
    resetPendingAdds()
    delete process.env.MERIDIAN_CREDENTIALS_READONLY
    delete process.env.MERIDIAN_API_KEY
    setCredentialStorePlatformForTests("linux")
    stubFetch(async input => { throw new Error(`Unexpected profile-add request: ${String(input)}`) })

    const authStatus = spyOn(models, "getClaudeAuthStatusAsync").mockResolvedValue({ loggedIn: true, subscriptionType: "max" })
    const run = ProfileFactsRefresh.prototype.run
    const refresh = spyOn(ProfileFactsRefresh.prototype, "run").mockImplementation(function (this: ProfileFactsRefresh, profileId, work) {
      const settled = run.call(this, profileId, work)
      factsRefreshes.push(settled)
      return settled
    })
    restore = () => { refresh.mockRestore(); authStatus.mockRestore() }

    app = createProxyServer({
      port: 0,
      host: "127.0.0.1",
      profiles: [{ id: "personal", claudeConfigDir: join(configDir, "profiles", "personal") }],
      defaultProfile: "personal",
      silent: true,
    }).app
  })

  afterEach(async () => {
    // The add route answers before these reads finish. Keep the fake fetch and
    // credential backend in place until the real refresh has settled.
    try {
      await Promise.all(factsRefreshes.splice(0))
    } finally {
      restore()
      globalThis.fetch = originalFetch
      stopBackgroundRefresh()
      setCredentialStorePlatformForTests(null)
      resetOrganizationLookupForTesting()
      resetPendingAdds()
      delete process.env.MERIDIAN_CREDENTIALS_READONLY
      delete process.env.MERIDIAN_API_KEY
      if (savedConfigDir !== undefined) process.env.MERIDIAN_CONFIG_DIR = savedConfigDir
      else delete process.env.MERIDIAN_CONFIG_DIR
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return app.fetch(new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }))
  }

  async function openAddLink(link: string): Promise<URL> {
    const response = await app.fetch(new Request(link, { method: "POST" }))
    expect(response.status).toBe(303)
    return new URL(response.headers.get("location") ?? "")
  }

  async function startAdd(profile: string): Promise<{ addId: string; state: string }> {
    const res = await post("/profiles/add/start", { profile })
    if (res.status !== 200) throw new Error(`start failed with ${res.status}`)
    const body: unknown = await res.json()
    if (typeof body !== "object" || body === null || !("addId" in body) || typeof body.addId !== "string"
      || !("authorizeUrl" in body) || typeof body.authorizeUrl !== "string") {
      throw new Error("Profile add did not return an add id and authorize URL")
    }
    const state = (await openAddLink(body.authorizeUrl)).searchParams.get("state")
    if (!state) throw new Error("authorize URL carried no state")
    return { addId: body.addId, state }
  }

  function profilesJson(): ProfileConfig[] {
    return JSON.parse(readFileSync(join(configDir, "profiles.json"), "utf-8"))
  }

  function stubFetch(handler: (...args: Parameters<typeof fetch>) => Promise<Response>): void {
    globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect })
  }

  function stubTokenEndpoint(makeResponse: () => Response | Promise<Response>) {
    const requests: Array<Record<string, unknown>> = []
    stubFetch(async (input, init) => {
      switch (String(input)) {
        case "https://api.anthropic.com/api/oauth/profile":
          return Response.json({ organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_5x" } })
        case "https://api.anthropic.com/api/oauth/usage?cedar_ember=1":
          return Response.json({ five_hour: { utilization: 0 } })
        case "https://platform.claude.com/v1/oauth/token":
          requests.push(JSON.parse(String(init?.body ?? "{}")))
          return makeResponse()
        default:
          throw new Error(`Unexpected profile-add request: ${String(input)}`)
      }
    })
    return requests
  }

  return {
    app: () => app,
    configDir: () => configDir,
    openAddLink,
    post,
    profilesJson,
    startAdd,
    stubFetch,
    stubTokenEndpoint,
    stubOkToken: () => stubTokenEndpoint(() => Response.json(TOKEN_RESPONSE)),
  }
}
