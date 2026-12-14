import { expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resetPendingAdds } from "../proxy/profileAdd"
import { resetPendingLogins } from "../proxy/profileLogin"
import { createProxyServer } from "../proxy/server"
import { setCredentialStorePlatformForTests, stopBackgroundRefresh } from "../proxy/tokenRefresh"

const HOSTED = "https://platform.claude.com/oauth/code/callback"
const PROXY = "https://meridian.example.invalid"
const HOOK = "https://hook.example.invalid/events"

it("confirms an exact local or relayed browser before issuing the same loopback Add grant", async () => {
  const dir = mkdtempSync(join(tmpdir(), "meridian-add-relay-"))
  const fixtureEnv = {
    MERIDIAN_CONFIG_DIR: dir,
    MERIDIAN_API_KEY: "fixture-api-key",
    MERIDIAN_HOOK_URL: HOOK,
    MERIDIAN_PUBLIC_URL: PROXY,
  }
  const previous = Object.fromEntries(Object.keys(fixtureEnv).map(key => [key, process.env[key]]))
  const originalFetch = globalThis.fetch
  const events: Array<{ event: string; callback: { url: string } }> = []
  const issued: string[] = []
  let close: (() => Promise<void>) | undefined
  try {
    Object.assign(process.env, fixtureEnv)
    setCredentialStorePlatformForTests("linux")
    const fixture = join(dir, "existing")
    mkdirSync(fixture)
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString())
      if (url.href === HOOK) {
        const event = await new Request(url.href, init).json()
        if (typeof event !== "object" || !event || !("event" in event) || typeof event.event !== "string"
          || !("callback" in event) || typeof event.callback !== "object" || !event.callback
          || !("url" in event.callback) || typeof event.callback.url !== "string") {
          throw new Error("Invalid fixture callback event")
        }
        events.push({ event: event.event, callback: { url: event.callback.url } })
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/v1/oauth/token" && url.hostname === "platform.claude.com") {
        const grant = await new Request(url.href, init).json() as { redirect_uri: string }
        issued.push(grant.redirect_uri)
        return Response.json({ access_token: "fixture-access", refresh_token: "fixture-refresh", expires_in: 3600 })
      }
      if (url.origin === "https://api.anthropic.com") return Response.json({})
      throw new Error("Unexpected fixture egress: " + url.origin)
    }, { preconnect: originalFetch.preconnect })
    const proxy = createProxyServer({ port: 38641, host: "127.0.0.1", silent: true,
      profiles: [{ id: "existing", claudeConfigDir: fixture }] })
    close = proxy.closeBackend
    const call = (path: string, init?: RequestInit) => proxy.app.fetch(new Request(new URL(path, PROXY).href, init))
    const authenticated = { "x-api-key": fixtureEnv.MERIDIAN_API_KEY }
    const begin = await call("/profiles/add/start", { method: "POST", headers: { ...authenticated, "Content-Type": "application/json", host: "meridian.example.invalid" }, body: JSON.stringify({ profile: "new-seat" }) })
    expect(begin.status).toBe(200)
    const { addId, autoAuthorizeUrl } = await begin.json() as { addId: string; autoAuthorizeUrl: string }
    expect((await call(autoAuthorizeUrl)).status).toBe(200)
    expect(events).toEqual([])

    const submit = (body: Record<string, string>, origin = PROXY) => call(autoAuthorizeUrl, {
      method: "POST", headers: { origin }, body: new URLSearchParams(body),
    })
    expect((await submit({ step: "prepare" }, "https://other.example.invalid")).status).toBe(403)
    expect(events).toEqual([])
    const response = await submit({ step: "prepare" })
    expect(response.status).toBe(200)
    const { probeUrl, marker } = await response.json() as { probeUrl: string; marker: string }
    const [opened] = events
    if (!opened) throw new Error("The explicit confirmation did not announce its callback")
    expect(opened.event).toBe("oauth.callback.listening")
    const probe = new URL(probeUrl)
    const relayedProbe = opened.callback.url + probe.pathname
    for (const url of [probeUrl, relayedProbe]) {
      const res = await call(url, { headers: { Origin: PROXY } })
      expect(res.status).toBe(200)
      expect(res.headers.get("Cache-Control")).toBe("no-store")
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(PROXY)
      expect(await res.text()).toBe(marker)
    }
    expect((await call(relayedProbe + "-other", { headers: { Origin: PROXY } })).status).toBe(404)

    const next = await submit({ step: "continue", decision: "probe_ok" })
    expect(next.status).toBe(303)
    const grant = new URL(next.headers.get("location") ?? "")
    expect(grant.searchParams.get("redirect_uri")).toBe("http://localhost:38641/callback")

    const fallback = await submit({ step: "continue", decision: "probe_timeout" })
    expect(new URL(fallback.headers.get("location") ?? "").searchParams.get("redirect_uri")).toBe(HOSTED)
    expect((await call(relayedProbe)).status).toBe(200)

    const callback = new URL(opened.callback.url + "/callback")
    callback.searchParams.set("code", "fixture-code")
    callback.searchParams.set("state", grant.searchParams.get("state") ?? "")
    expect((await call(callback.href)).status).toBe(200)
    expect(issued).toEqual(["http://localhost:38641/callback"])
    expect((await call(callback.href)).status).toBe(404)
    const status = await call(`/profiles/add/status?addId=${addId}`, { headers: authenticated })
    expect(await status.json()).toEqual({ profileId: "new-seat", status: "completed" })
  } finally {
    await close?.()
    globalThis.fetch = originalFetch
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    resetPendingAdds()
    resetPendingLogins()
    setCredentialStorePlatformForTests(null)
    stopBackgroundRefresh()
    rmSync(dir, { recursive: true, force: true })
  }
})
