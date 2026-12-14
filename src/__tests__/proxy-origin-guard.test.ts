/**
 * Which browser pages may call Meridian.
 *
 * Without MERIDIAN_API_KEY, `/v1/*` needs no credential, so the only thing
 * that stops an arbitrary web page from spending the subscription through
 * 127.0.0.1 and reading the reply is the browser's same-origin policy - which a
 * wildcard `Access-Control-Allow-Origin` switched off. A request is refused
 * when a browser says it comes from another site; requests without `Origin`
 * (SDKs, curl, the CLI) are unaffected.
 */
import { afterEach, describe, expect, it } from "bun:test"
import { createProxyServer } from "../proxy/server"

const SAVED = Object.fromEntries(["MERIDIAN_ALLOWED_ORIGINS", "MERIDIAN_ALLOWED_HOSTS", "MERIDIAN_PUBLIC_URL"].map(name => [name, process.env[name]]))

afterEach(() => {
  for (const [name, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

const SERVED = "meridian-dev.mini.example.ts.net"

async function call(path: string, headers: Record<string, string>, method = "GET", body?: string, peer = "127.0.0.1") {
  const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
  return app.fetch(new Request(`http://127.0.0.1:3456${path}`, { method, headers, ...(body === undefined ? {} : { body }) }),
    { incoming: { socket: { remoteAddress: peer } } })
}

const message = JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 1, messages: [] })

describe("cross-site browser callers are refused on every route", () => {
  it("refuses a page from another site calling /v1/messages, and grants it no CORS read", async () => {
    const response = await call("/v1/messages", { host: "127.0.0.1:3456", origin: "https://evil.example", "content-type": "application/json" }, "POST", message)
    expect(response.status).toBe(403)
    expect(response.headers.get("access-control-allow-origin")).toBeNull()
  })

  it("refuses the CORS preflight of another site", async () => {
    const response = await call("/v1/messages", {
      host: "127.0.0.1:3456", origin: "https://evil.example",
      "access-control-request-method": "POST", "access-control-request-headers": "content-type",
    }, "OPTIONS")
    expect(response.status).toBe(403)
    expect(response.headers.get("access-control-allow-origin")).toBeNull()
  })

  it("refuses another site even on public routes", async () => {
    expect((await call("/livez", { host: "127.0.0.1:3456", origin: "https://evil.example" })).status).toBe(403)
  })

  it("refuses a DNS-rebound page writing under the attacker's name, even with a forged X-Forwarded-Host", async () => {
    for (const headers of [{}, { "x-forwarded-host": "evil.example:3456" }] as Record<string, string>[]) {
      const response = await call("/v1/messages", { host: "evil.example:3456", origin: "http://evil.example:3456", "content-type": "application/json", ...headers }, "POST", message)
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ code: "forbidden_host" })
    }
  })

  it("refuses a DNS-rebound page reading without Origin or fetch metadata, as plain http pages send", async () => {
    const response = await call("/profiles/list", { host: "evil.example:3456" })
    expect(response.status).toBe(403)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.json()).toMatchObject({ code: "forbidden_host" })
  })

  it("refuses an unconfigured name, wherever the request comes from", async () => {
    expect((await call("/livez", { host: SERVED, origin: `https://${SERVED}`, "x-forwarded-host": SERVED })).status).toBe(403)
    expect((await call("/livez", { host: SERVED }, "GET", undefined, "192.0.2.12")).status).toBe(403)
  })

  it("refuses a request the browser marks cross-site even without Origin", async () => {
    expect((await call("/livez", { host: "127.0.0.1:3456", "sec-fetch-site": "cross-site" })).status).toBe(403)
    expect((await call("/v1/messages", { host: "127.0.0.1:3456", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }, "POST", message)).status).toBe(403)
  })

  it("refuses the opaque null origin", async () => {
    expect((await call("/livez", { host: "127.0.0.1:3456", origin: "null" })).status).toBe(403)
  })
})

describe("Meridian's own pages and non-browser clients keep working", () => {
  it("serves a client that sends no Origin, with no wildcard CORS header", async () => {
    const response = await call("/livez", { host: "127.0.0.1:3456" })
    expect(response.status).toBe(200)
    expect(response.headers.get("access-control-allow-origin")).toBeNull()
  })

  it("serves its own page on loopback", async () => {
    const response = await call("/livez", { host: "127.0.0.1:3456", origin: "http://127.0.0.1:3456" })
    expect(response.status).toBe(200)
    expect(response.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:3456")
  })

  it("serves its own page under a name MERIDIAN_ALLOWED_HOSTS admits, exactly or by domain", async () => {
    for (const allowed of [SERVED, ".example.ts.net", ".MINI.example.ts.net"]) {
      process.env.MERIDIAN_ALLOWED_HOSTS = `other.example, ${allowed}`
      for (const host of [SERVED, `${SERVED}:443`]) {
        const response = await call("/livez", { host, origin: `https://${SERVED}` })
        expect(response.status).toBe(200)
        expect(response.headers.get("access-control-allow-origin")).toBe(`https://${SERVED}`)
      }
    }
    process.env.MERIDIAN_ALLOWED_HOSTS = ".ts.net"
    expect((await call("/livez", { host: "evil-ts.net" })).status).toBe(403)
  })

  it("serves the name of MERIDIAN_PUBLIC_URL and of MERIDIAN_ALLOWED_ORIGINS", async () => {
    process.env.MERIDIAN_PUBLIC_URL = `https://${SERVED}/profiles`
    expect((await call("/livez", { host: SERVED, origin: `https://${SERVED}` })).status).toBe(200)
    delete process.env.MERIDIAN_PUBLIC_URL
    process.env.MERIDIAN_ALLOWED_ORIGINS = `https://${SERVED.toUpperCase()}/`
    expect((await call("/livez", { host: SERVED })).status).toBe(200)
  })

  it("serves loopback names, *.localhost and IP literals without configuration", async () => {
    for (const host of ["localhost:3456", "meridian-proxy.localhost:3450", "127.0.0.1:3456", "[::1]:3456", "192.0.2.12:3456", "[2001:db8::1]:3456"]) {
      const response = await call("/livez", { host, origin: `http://${host}` })
      expect(response.status).toBe(200)
      expect(response.headers.get("access-control-allow-origin")).toBe(`http://${host}`)
    }
    expect((await call("/livez", { host: "meridian.lan:80", origin: "http://meridian.lan" })).status).toBe(403)
    process.env.MERIDIAN_ALLOWED_HOSTS = "meridian.lan"
    expect((await call("/livez", { host: "meridian.lan:80", origin: "http://meridian.lan" })).status).toBe(200)
  })

  it("lets a page under one served name call through an ingress that hands it on under another", async () => {
    process.env.MERIDIAN_ALLOWED_HOSTS = `.example.ts.net, meridian-proxy.m4max.example.net`
    const response = await call("/livez", { host: SERVED, origin: "https://meridian-proxy.m4max.example.net" }, "POST", "{}")
    expect(response.status).not.toBe(403)
    expect(response.headers.get("access-control-allow-origin")).toBe("https://meridian-proxy.m4max.example.net")
    expect((await call("/livez", { host: SERVED, origin: "http://meridian-proxy.m4max.example.net" }, "POST", "{}")).status).toBe(403)
    expect((await call("/livez", { host: "127.0.0.1:3456", origin: "http://localhost:8080" }, "POST", "{}")).status).toBe(403)
    expect((await call("/livez", { host: "127.0.0.1:3456", origin: "https://evil.example" }, "POST", "{}")).status).toBe(403)
  })

  it("admits another served name's page only on the default https port, and only for exact names", async () => {
    process.env.MERIDIAN_ALLOWED_HOSTS = `${SERVED}, .example.net`
    process.env.MERIDIAN_ALLOWED_ORIGINS = "https://portal.example"
    for (const host of [SERVED, "127.0.0.1:3456"]) {
      expect((await call("/livez", { host, origin: `https://${SERVED}` }, "POST", "{}")).status).not.toBe(403)
      expect((await call("/livez", { host, origin: `https://${SERVED}:8443` }, "POST", "{}")).status).toBe(403)
      expect((await call("/livez", { host, origin: "https://anything.example.net" }, "POST", "{}")).status).toBe(403)
    }
    expect((await call("/livez", { host: SERVED, origin: "https://portal.example:8443" }, "POST", "{}")).status).toBe(403)
  })

  it("accepts a configured origin that spells out its default port, and ignores one with a path", async () => {
    process.env.MERIDIAN_ALLOWED_ORIGINS = "https://portal.example:443, https://other.example/app"
    expect((await call("/livez", { host: "127.0.0.1:3456", origin: "https://portal.example" })).status).toBe(200)
    expect((await call("/livez", { host: "127.0.0.1:3456", origin: "https://other.example" })).status).toBe(403)
  })

  it("exempts only the sign-in callback from the cross-site refusal, not every navigation", async () => {
    const navigate = { host: "localhost:3456", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }
    expect((await call("/design-login", navigate)).status).toBe(403)
    expect((await call("/profiles", navigate)).status).toBe(403)
    expect((await call("/callback/unknown-id/callback?code=x&state=y", navigate)).status).not.toBe(403)
  })

  it("lets the identity provider's cross-site redirect reach the sign-in callback", async () => {
    const response = await call("/callback?code=x&state=unknown", { host: "localhost:3456", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" })
    expect(response.status).not.toBe(403)
    expect(response.headers.get("access-control-allow-origin")).toBeNull()
  })

  it("serves an origin named in MERIDIAN_ALLOWED_ORIGINS", async () => {
    process.env.MERIDIAN_ALLOWED_ORIGINS = "https://Portal.example/, https://other.example"
    const response = await call("/livez", { host: "127.0.0.1:3456", origin: "https://portal.example", "sec-fetch-site": "cross-site" })
    expect(response.status).toBe(200)
    expect(response.headers.get("access-control-allow-origin")).toBe("https://portal.example")
    expect((await call("/livez", { host: "127.0.0.1:3456", origin: "https://portal.example/" })).status).toBe(403)
  })

  it("lets its served page probe a sign-in's status on loopback", async () => {
    const response = await call("/profiles/login/status?loginId=unknown", { host: "localhost:3456", origin: `https://${SERVED}` })
    expect(response.status).not.toBe(403)
    expect(response.headers.get("access-control-allow-origin")).toBe(`https://${SERVED}`)
  })

  it("does not extend the probe exception to writes", async () => {
    const response = await call("/profiles/login/status?loginId=unknown", { host: "localhost:3456", origin: "https://evil.example" }, "POST", "{}")
    expect(response.status).toBe(403)
  })
})
