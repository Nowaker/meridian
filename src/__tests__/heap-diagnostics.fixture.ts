import { expect, test } from "bun:test"
import { serve } from "@hono/node-server"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createProxyServer } from "../proxy/server"
import { ensureTokenRouteSecret, TOKEN_ROUTE_SECRET_FILE, TOKEN_ROUTE_SECRET_HEADER } from "../proxy/tokenRouteSecret"

async function withHeapListener(typesEnabled: boolean, run: (path: string) => Promise<void>) {
  const config = mkdtempSync(join(tmpdir(), "meridian-heap-"))
  const previous = { ...process.env }
  process.env.MERIDIAN_CONFIG_DIR = config
  process.env.MERIDIAN_HEAP_DIAGNOSTICS_TYPES = typesEnabled ? "1" : "0"
  process.env.MERIDIAN_API_KEY = "heap-test-key"
  const { app, closeBackend } = createProxyServer({ host: "127.0.0.1", port: 0 })
  const secretPath = join(config, TOKEN_ROUTE_SECRET_FILE)
  rmSync(secretPath, { force: true })
  const listening = Promise.withResolvers<number>()
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, info => listening.resolve(info.port))
  server.once("error", listening.reject)
  try {
    await run(`http://127.0.0.1:${await listening.promise}/diagnostics/heap`)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await closeBackend?.()
    for (const key of ["MERIDIAN_CONFIG_DIR", "MERIDIAN_API_KEY", "MERIDIAN_HEAP_DIAGNOSTICS_TYPES"]) {
      const value = previous[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(config, { recursive: true, force: true })
  }
}

test("heap diagnostics require direct authenticated HTTP, never create a secret, and default to scalars", async () => {
  await withHeapListener(false, async path => {
    const api = { authorization: "Bearer heap-test-key" }
    const get = async (status: number, headers: Record<string, string>, query = "") => {
      const response = await fetch(path + query, { headers: { connection: "close", ...headers }, signal: AbortSignal.timeout(3000) })
      expect(response.status).toBe(status)
      expect(response.headers.get("cache-control")).toBe("no-store")
      return response.json()
    }

    await get(401, {})
    await get(403, api)
    await get(503, { ...api, [TOKEN_ROUTE_SECRET_HEADER]: "wrong" })
    expect(existsSync(join(process.env.MERIDIAN_CONFIG_DIR ?? "", TOKEN_ROUTE_SECRET_FILE))).toBe(false)
    const secret = ensureTokenRouteSecret()
    const operator = { ...api, [TOKEN_ROUTE_SECRET_HEADER]: secret }
    await get(403, { ...operator, [TOKEN_ROUTE_SECRET_HEADER]: "wrong" })
    await get(403, { ...operator, "x-forwarded-for": "127.0.0.1" })
    await get(403, { ...operator, origin: new URL(path).origin })
    await get(403, { ...operator, host: "foreign.example" })
    const scalar = await get(200, operator)
    expect(scalar).toMatchObject({ pid: process.pid, inFlight: 0, asOf: expect.any(String), memory: { rss: expect.any(Number) }, bunHeapSize: expect.any(Number) })
    expect(scalar).not.toHaveProperty("types")
    expect(await get(409, operator, "?types=1")).toMatchObject({ pid: process.pid, code: "types_disabled" })
  })
})

test("an explicitly enabled idle type walk returns counts and cools down the next request", async () => {
  await withHeapListener(true, async path => {
    const headers = {
      connection: "close", authorization: "Bearer heap-test-key",
      [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret(),
    }
    const get = () => fetch(`${path}?types=1`, { headers, signal: AbortSignal.timeout(3000) })
    const response = await get()
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual({
      pid: process.pid, asOf: expect.any(String), memory: {
        rss: expect.any(Number), heapTotal: expect.any(Number), heapUsed: expect.any(Number),
        external: expect.any(Number), arrayBuffers: expect.any(Number),
      }, bunHeapSize: expect.any(Number), inFlight: 0, truncated: expect.any(Boolean),
      types: expect.arrayContaining([{ type: "Object", count: expect.any(Number) }]),
    })
    if (typeof body !== "object" || body === null || !("types" in body) || !Array.isArray(body.types)) {
      throw new TypeError("Expected a heap type count array")
    }
    expect(body.types.length).toBeLessThanOrEqual(128)
    for (const row of body.types) {
      expect(row).toEqual({ type: expect.any(String), count: expect.any(Number) })
    }
    const refused = await get()
    expect(refused.status).toBe(429)
    expect(await refused.json()).toMatchObject({ pid: process.pid, code: "types_cooldown" })
  })
}, 15_000)
