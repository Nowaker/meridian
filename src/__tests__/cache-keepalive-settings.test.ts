/** GET/PUT /settings/api/cache-keepalive: who decides about keepalive, and that a supervisor's default never undoes a person's choice. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cacheKeepaliveSettingsResponse } from "../proxy/cacheKeepaliveSettings"

const ENV_KEYS = ["MERIDIAN_CONFIG_DIR", "MERIDIAN_CACHE_KEEPALIVE", "MERIDIAN_CACHE_KEEPALIVE_MAX_BEATS", "CLAUDE_PROXY_CACHE_KEEPALIVE", "CLAUDE_PROXY_CACHE_KEEPALIVE_MAX_BEATS"]
const URL_ = "http://localhost/settings/api/cache-keepalive"
const saved: Record<string, string | undefined> = {}
let dir: string

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  dir = mkdtempSync(join(tmpdir(), "meridian-keepalive-settings-"))
  process.env.MERIDIAN_CONFIG_DIR = dir
})
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  rmSync(dir, { recursive: true, force: true })
})

const get = async () => await (await cacheKeepaliveSettingsResponse(new Request(URL_), () => {})).json() as Record<string, unknown>
const put = async (body: unknown, headers: Record<string, string> = {}) => {
  const response = await cacheKeepaliveSettingsResponse(new Request(URL_, { method: "PUT", headers, body: typeof body === "string" ? body : JSON.stringify(body) }), () => {})
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

describe("cache keepalive settings", () => {
  it("is off with three beats until someone decides", async () => {
    expect(await get()).toEqual({
      mode: "off", source: "default", maxBeats: 3, maxBeatsSource: "default", cacheKeepalive: null, supervisor: null, limits: { maxBeats: { min: 1, max: 24 } },
    })
  })

  it("takes a supervisor's default at once and gives it up again on null", async () => {
    expect((await put({ supervisor: { enabled: true, maxBeats: 5 } })).body).toMatchObject({ mode: "auto", source: "supervisor", maxBeats: 5, maxBeatsSource: "supervisor", cacheKeepalive: null })
    expect((await put({ supervisor: { enabled: false, maxBeats: 5 } })).body).toMatchObject({ mode: "off", source: "supervisor" })
    expect((await put({ supervisor: null })).body).toMatchObject({ mode: "off", source: "default", maxBeats: 3, supervisor: null })
  })

  it.each([[false, "off"], [true, "auto"], ["client", "client"]] as const)("a person's %p outranks the supervisor's default, which stays beside it", async (cacheKeepalive, mode) => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeepalive, layout: "wide" }))
    const after = await put({ supervisor: { enabled: mode === "off", maxBeats: 4 } })
    expect(after.body).toMatchObject({ mode, source: "setting", maxBeats: 4, cacheKeepalive, supervisor: { enabled: mode === "off", maxBeats: 4 } })
    // Taking the person's value away leaves the default in force and the rest of the file alone.
    expect((await put({ cacheKeepalive: null })).body).toMatchObject({ source: "supervisor", cacheKeepalive: null })
    expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))).toEqual({ layout: "wide", cacheKeepaliveSupervisor: { enabled: mode === "off", maxBeats: 4 } })
  })

  it("names the environment where it decides, each value by itself", async () => {
    await put({ cacheKeepalive: true, supervisor: { enabled: true, maxBeats: 5 } })
    process.env.MERIDIAN_CACHE_KEEPALIVE = "0"
    expect(await get()).toMatchObject({ mode: "off", source: "env", maxBeats: 5, maxBeatsSource: "supervisor" })
    process.env.MERIDIAN_CACHE_KEEPALIVE = "maybe"
    process.env.MERIDIAN_CACHE_KEEPALIVE_MAX_BEATS = "7"
    expect(await get()).toMatchObject({ mode: "auto", source: "setting", maxBeats: 7, maxBeatsSource: "env" })
  })

  it.each([
    ["not JSON", "{"], ["a list", []], ["a text for cacheKeepalive", { cacheKeepalive: "true" }], ["no beats", { supervisor: { enabled: true } }],
    ["too few beats", { supervisor: { enabled: true, maxBeats: 0 } }], ["too many", { supervisor: { enabled: true, maxBeats: 25 } }], ["a bare boolean", { supervisor: true }],
    ["one good value beside a bad one", { cacheKeepalive: true, supervisor: { enabled: 1, maxBeats: 3 } }],
  ])("refuses %s and saves nothing", async (_name, body) => {
    expect((await put(body)).status).toBe(400)
    expect(await get()).toMatchObject({ source: "default", cacheKeepalive: null, supervisor: null })
  })

  it("refuses another site's page", async () => {
    expect((await put({ cacheKeepalive: true }, { origin: "http://elsewhere.example" })).status).toBe(403)
  })

  it("reads an unusable saved default as none", async () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ cacheKeepaliveSupervisor: { enabled: "yes" } }))
    expect(await get()).toMatchObject({ mode: "off", source: "default", supervisor: null })
  })
})
