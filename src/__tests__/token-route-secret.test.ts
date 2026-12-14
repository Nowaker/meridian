import { afterEach, describe, expect, it } from "bun:test"
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createProxyServer } from "../proxy/server"
import { configPath } from "../configDir"
import { ensureTokenRouteSecret, TOKEN_ROUTE_SECRET_FILE, TOKEN_ROUTE_SECRET_HEADER } from "../proxy/tokenRouteSecret"

const loopback = { incoming: { socket: { remoteAddress: "127.0.0.1" } } }
const secretPath = () => configPath(TOKEN_ROUTE_SECRET_FILE)
const emptyPush = JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), source: "fixture", claude: [], chatgpt: [] })

function exportRequest(headers: Record<string, string> = {}, host = "127.0.0.1:3899"): Request {
  return new Request(`http://${host}/profiles/access-tokens`, { headers: { host, ...headers } })
}

function pushRequest(headers: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1:3899/profiles/injected-tokens", {
    method: "POST", headers: { host: "127.0.0.1:3899", "content-type": "application/json", ...headers }, body: emptyPush,
  })
}

afterEach(() => rmSync(secretPath(), { force: true }))

describe("token route secret", () => {
  it("is created once, 0600, and survives a second server", () => {
    rmSync(secretPath(), { force: true })
    createProxyServer({ port: 0, host: "127.0.0.1" })
    expect(existsSync(secretPath())).toBe(true)
    expect(lstatSync(secretPath()).mode & 0o777).toBe(0o600)
    const first = readFileSync(secretPath(), "utf8").trim()
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/)
    createProxyServer({ port: 0, host: "127.0.0.1" })
    expect(readFileSync(secretPath(), "utf8").trim()).toBe(first)
  })

  it("refuses both token routes from loopback without the secret", async () => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
    const exported = await app.fetch(exportRequest(), loopback)
    expect(exported.status).toBe(403)
    expect(exported.headers.get("cache-control")).toBe("no-store")
    expect(await exported.json()).toMatchObject({ code: "token_secret_required" })
    const pushed = await app.fetch(pushRequest(), loopback)
    expect(pushed.status).toBe(403)
    expect(await pushed.json()).toMatchObject({ code: "token_secret_required" })
  })

  it("refuses a wrong secret of any length", async () => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
    for (const wrong of ["x", "A".repeat(43), `${readFileSync(secretPath(), "utf8").trim()}x`]) {
      const response = await app.fetch(exportRequest({ [TOKEN_ROUTE_SECRET_HEADER]: wrong }), loopback)
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ code: "token_secret_required" })
    }
  })

  it("serves both routes with the secret from loopback", async () => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
    const secret = readFileSync(secretPath(), "utf8").trim()
    const exported = await app.fetch(exportRequest({ [TOKEN_ROUTE_SECRET_HEADER]: secret }), loopback)
    expect(exported.status).toBe(200)
    expect(await exported.json()).toMatchObject({ version: 1, claude: expect.any(Array), chatgpt: expect.any(Array) })
    const pushed = await app.fetch(pushRequest({ [TOKEN_ROUTE_SECRET_HEADER]: secret }), loopback)
    expect(pushed.status).toBe(200)
  })

  it("still requires a loopback peer and Host when the secret is right", async () => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
    const secret = readFileSync(secretPath(), "utf8").trim()
    const remote = await app.fetch(exportRequest({ [TOKEN_ROUTE_SECRET_HEADER]: secret }), { incoming: { socket: { remoteAddress: "192.168.1.20" } } })
    expect(remote.status).toBe(403)
    const forgedHost = await app.fetch(exportRequest({ [TOKEN_ROUTE_SECRET_HEADER]: secret }, "meridian.example"), loopback)
    expect(forgedHost.status).toBe(403)
  })

  it("refuses, without repairing, a secret file others can read", async () => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
    const secret = readFileSync(secretPath(), "utf8").trim()
    chmodSync(secretPath(), 0o644)
    const response = await app.fetch(exportRequest({ [TOKEN_ROUTE_SECRET_HEADER]: secret }), loopback)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: "token_secret_unavailable" })
    expect(lstatSync(secretPath()).mode & 0o777).toBe(0o644)
  })

  it("refuses a FIFO or an oversized file instead of hanging or reading it", () => {
    rmSync(secretPath(), { force: true })
    expect(spawnSync("mkfifo", [secretPath()]).status).toBe(0)
    expect(() => ensureTokenRouteSecret()).toThrow("not a regular file")
    rmSync(secretPath(), { force: true })
    writeFileSync(secretPath(), "A".repeat(4096), { mode: 0o600 })
    expect(() => ensureTokenRouteSecret()).toThrow("does not hold")
  })

  it("lets concurrent creators agree on one secret and leaves no temporary file", async () => {
    rmSync(secretPath(), { force: true })
    const secrets = await Promise.all(Array.from({ length: 8 }, () => Promise.resolve().then(() => ensureTokenRouteSecret())))
    expect(new Set(secrets).size).toBe(1)
    expect(readdirSync(configPath()).filter(name => name.startsWith(`${TOKEN_ROUTE_SECRET_FILE}.`))).toEqual([])
  })

  it("makes a new secret on the next request after the file is deleted", async () => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
    const before = readFileSync(secretPath(), "utf8").trim()
    rmSync(secretPath())
    const refused = await app.fetch(exportRequest({ [TOKEN_ROUTE_SECRET_HEADER]: before }), loopback)
    expect(refused.status).toBe(403)
    const after = readFileSync(secretPath(), "utf8").trim()
    expect(after).not.toBe(before)
    expect((await app.fetch(exportRequest({ [TOKEN_ROUTE_SECRET_HEADER]: after }), loopback)).status).toBe(200)
  })

  it("refuses a symlinked secret file", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "token-secret-target-"))
    try {
      const target = join(elsewhere, "secret")
      writeFileSync(target, "A".repeat(43), { mode: 0o600 })
      rmSync(secretPath(), { force: true })
      symlinkSync(target, secretPath())
      expect(() => ensureTokenRouteSecret()).toThrow()
      const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
      const response = await app.fetch(exportRequest({ [TOKEN_ROUTE_SECRET_HEADER]: "A".repeat(43) }), loopback)
      expect(response.status).toBe(503)
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })
})
