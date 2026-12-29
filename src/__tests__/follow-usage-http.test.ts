import { expect, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { createOwnedCredentialStore } from "./modelsMock"

installSdkMock(() => ({
  query: () => { throw new Error("Unexpected SDK query") },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "follow-usage-http.test.ts")

const { startProxyServer } = await import("../proxy/server")
const { FOLLOW_USAGE_MAX_AGE_MS, resetFollowedUsage } = await import("../proxy/followUsage")
const { resetOAuthUsageCache } = await import("../proxy/oauthUsage")
const tokens = await import("../proxy/tokenRefresh")

test("a live loopback setting follows peer quota without polling Anthropic until the peer expires", async () => {
  const root = mkdtempSync(join(tmpdir(), "meridian-follow-http-"))
  const savedEnv = new Map<string, string | undefined>()
  const realFetch = globalThis.fetch
  const realNow = Date.now
  let now = realNow()
  const fetchedAt = now - 15_000
  const peerRequests: string[] = []
  const providerRequests: string[] = []
  const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const { pathname, search } = new URL(request.url)
    peerRequests.push(pathname + search)
    if (pathname + search !== "/v1/usage/quota/all?cached=1") return new Response(null, { status: 404 })
    return Response.json({ instanceId: "synthetic-source", profiles: [{
      id: "work", fetchedAt, stale: true,
      windows: [
        { type: "five_hour", utilization: 0.23, resetsAt: now + 3_600_000 },
        { type: "seven_day", utilization: 0.34, resetsAt: now + 86_400_000 },
      ],
    }] })
  } })
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const { pathname } = new URL(request.url)
    providerRequests.push(pathname)
    if (pathname !== "/api/oauth/usage") return new Response(null, { status: 404 })
    return Response.json({ five_hour: { utilization: 47, resets_at: new Date(now + 3_600_000).toISOString() } })
  } })
  const source = peer.url.origin
  const providerOrigin = provider.url.origin
  const scratchCredentials = spyOn(tokens, "createPlatformCredentialStore").mockImplementation(options =>
    createOwnedCredentialStore(root, options?.claudeConfigDir ?? join(root, "default")))
  let proxy: Awaited<ReturnType<typeof startProxyServer>> | undefined
  try {
    const configDir = join(root, "work")
    for (const [key, value] of Object.entries({
      MERIDIAN_CONFIG_DIR: root, CLAUDE_CONFIG_DIR: join(root, "default"),
      MERIDIAN_ROUTING: "priority", MERIDIAN_FOLLOW_USAGE_FROM: undefined,
      MERIDIAN_CREDENTIALS_READONLY: "1", MERIDIAN_SESSION_PLACEMENT: "1",
    })) {
      savedEnv.set(key, process.env[key])
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    mkdirSync(configDir)
    writeFileSync(join(configDir, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "synthetic-access", refreshToken: "synthetic-refresh", expiresAt: now + 86_400_000 },
    }), { mode: 0o600 })
    Date.now = () => now
    tokens.setCredentialStorePlatformForTests("linux")
    resetFollowedUsage()
    resetOAuthUsageCache()
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.origin === source) return realFetch(input, init)
      if (url.origin === "https://api.anthropic.com") {
        return realFetch(new URL(url.pathname + url.search, providerOrigin), { ...init, redirect: "error" })
      }
      throw new Error(`Unexpected outbound request to ${url.origin}`)
    }, { preconnect: realFetch.preconnect })

    proxy = await startProxyServer({ backend: "claude", port: 0, host: "127.0.0.1", silent: true,
      profiles: [{ id: "work", type: "claude-max", claudeConfigDir: configDir }], defaultProfile: "work" })
    const address = proxy.server.address()
    if (!address || typeof address === "string") throw new Error("Meridian did not bind a TCP listener")
    const request = (path: string, init?: RequestInit) =>
      realFetch(`http://127.0.0.1:${address.port}${path}`, { signal: AbortSignal.timeout(2_000), ...init })
    const call = async (path: string, init?: RequestInit) => {
      const response = await request(path, init)
      expect(response.status).toBe(200)
      return response.json()
    }
    const routing = "/settings/api/routing"
    const quota = "/v1/usage/quota/all"
    const placement = "/profiles/sessions"
    const update = { method: "PUT", body: JSON.stringify({ followUsageFrom: source }) }
    for (const [name, value] of [["cookie", "test=1"], ["x-forwarded-for", "198.51.100.1"]] as const) {
      const denied = await request(routing, { ...update, headers: { "Content-Type": "application/json", [name]: value } })
      expect(denied.status).toBe(403)
      await denied.text()
    }
    expect(await call(routing)).toMatchObject({ followUsageFrom: null })
    expect(await call(placement)).toMatchObject({ outlook: { claude: { unmeasured: ["work"] } } })
    await call(routing, { ...update, headers: { "Content-Type": "application/json" } })
    expect(await call(routing)).toMatchObject({ followUsageFrom: source })

    const deadline = realNow() + 2_000
    let view = await call(placement) as { readonly outlook: { readonly claude: { readonly unmeasured: readonly string[] } } }
    while (view.outlook.claude.unmeasured.includes("work") && realNow() < deadline) view = await call(placement) as typeof view
    expect(view.outlook.claude.unmeasured).toEqual([])
    expect(await call(quota)).toMatchObject({ profiles: [{
      id: "work", fetchedAt, stale: true, windows: [
        { type: "five_hour", utilization: 0.23 }, { type: "seven_day", utilization: 0.34 },
      ],
    }] })
    expect(peerRequests).toEqual([`${quota}?cached=1`])
    expect(await call(`${quota}?cached=1`)).toMatchObject({ instanceId: expect.any(String), profiles: [{
      id: "work", fetchedAt: null, windows: [],
    }] })
    expect(providerRequests).toEqual([])

    await peer.stop(true)
    now += FOLLOW_USAGE_MAX_AGE_MS + 1
    const takeover = await call(quota)
    expect(providerRequests).toEqual(["/api/oauth/usage"])
    expect(takeover).toMatchObject({ profiles: [{
      id: "work", fetchedAt: now, stale: false, windows: [{ type: "five_hour", utilization: 0.47 }],
    }] })
  } finally {
    try { await proxy?.close() }
    finally {
      await Promise.all([peer.stop(true), provider.stop(true)])
      globalThis.fetch = realFetch
      Date.now = realNow
      scratchCredentials.mockRestore()
      tokens.setCredentialStorePlatformForTests(null)
      resetFollowedUsage()
      resetOAuthUsageCache()
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    }
  }
}, 10_000)
