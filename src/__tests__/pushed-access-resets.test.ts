/**
 * An account served on access another Meridian pushes, without a login of its
 * own: its usage is read and its banked reset redeemed with that access, no
 * login is renewed, and nothing is sent once the access has run out.
 */
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installLoggerMock } from "./loggerMock"
import { ensureTokenRouteSecret, TOKEN_ROUTE_SECRET_HEADER } from "../proxy/tokenRouteSecret"

installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn() }))

const { setCredentialStorePlatformForTests } = await import("../proxy/tokenRefresh")
const { resetOAuthUsageCache } = await import("../proxy/oauthUsage")
const { createProxyServer } = await import("../proxy/server")
const { rateLimitStore } = await import("../proxy/rateLimitStore")

const PUSHED = "synthetic-pushed-access"
const ORGANIZATION = "11111111-1111-4111-8111-111111111111"
let root = ""
let savedConfig: string | undefined
let sent: { url: string; method: string; bearer: string | null }[] = []
let network: ReturnType<typeof spyOn>
let app: ReturnType<typeof createProxyServer>["app"]

const incoming = { incoming: { socket: { remoteAddress: "127.0.0.1" } } }
const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => app.fetch(new Request(`http://localhost${path}`, {
  method, headers: { host: "localhost", "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
}), incoming)
const push = (expiresAt: number) => call("POST", "/profiles/injected-tokens", {
  version: 1, generatedAt: new Date().toISOString(), source: "synthetic-master", chatgpt: [], claude: [{ id: "lent", accessToken: PUSHED, expiresAt }],
}, { [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() })
const entry = async () => ((await (await call("GET", "/v1/usage/quota/all")).json()) as any).profiles.find((p: any) => p.id === "lent")
const redeem = (requestId = "Request-1") => call("POST", "/v1/usage/quota/reset", { profile: "lent", grantId: "grant_1", requestId })

beforeEach(() => {
  setCredentialStorePlatformForTests("linux")
  root = mkdtempSync(join(tmpdir(), "meridian-pushed-resets-"))
  savedConfig = process.env.MERIDIAN_CONFIG_DIR
  process.env.MERIDIAN_CONFIG_DIR = root
  mkdirSync(join(root, "lent"))
  // What a machine without the login holds: an entry with nothing in it.
  writeFileSync(join(root, "lent", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "" } }), { mode: 0o600 })
  sent = []
  resetOAuthUsageCache()
  rateLimitStore.clear()
  const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input)
    sent.push({ url, method: init?.method ?? "GET", bearer: new Headers(init?.headers).get("authorization") })
    if (url.includes("/api/oauth/usage")) return Response.json({
      five_hour: { utilization: 40, resets_at: null }, seven_day: { utilization: 82, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
      cedar_ember: { eligible: true, next_grant_id: "grant_1", grants: [{ id: "grant_1", resets_left: 1, clears: ["five_hour", "seven_day"] }] },
    })
    if (url.endsWith("/api/oauth/profile")) return Response.json({ organization: { uuid: ORGANIZATION } })
    if (url.endsWith("/reset_rate_limits")) return Response.json({ result: "reset", resets_left: 0, cleared: ["five_hour", "seven_day"] })
    throw new Error(`Unexpected request: ${url}`)
  }
  network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(answer, { preconnect: () => {} }) as typeof fetch)
  app = createProxyServer({ port: 0, host: "127.0.0.1", profiles: [{ id: "lent", claudeConfigDir: join(root, "lent") }], defaultProfile: "lent" }).app
})

afterEach(() => {
  setSystemTime()
  network.mockRestore()
  setCredentialStorePlatformForTests(null)
  resetOAuthUsageCache()
  rateLimitStore.clear()
  if (savedConfig === undefined) delete process.env.MERIDIAN_CONFIG_DIR
  else process.env.MERIDIAN_CONFIG_DIR = savedConfig
  rmSync(root, { recursive: true, force: true })
})

test("a refresh reads with the pushed access, and the reading stands in the list without polling", async () => {
  expect((await (await call("GET", "/settings/api/routing")).json() as any).capabilities).toContain("pushed-access-resets-v1")
  expect((await push(Date.now() + 3_600_000)).status).toBeLessThan(300)
  expect(await entry()).toMatchObject({ fetchedAt: null, error: "no_token" })
  expect(sent).toEqual([])

  const refreshed = await (await call("POST", "/profiles/lent/usage/refresh")).json() as any
  expect(refreshed).toMatchObject({ profile: "lent", refreshed: true })
  expect(sent.map(r => r.bearer)).toEqual([`Bearer ${PUSHED}`])
  const listed = await entry()
  expect(listed).toMatchObject({ error: null, stale: false, bankedResets: { nextGrantId: "grant_1", grants: [{ id: "grant_1", resetsLeft: 1 }] } })
  expect(listed.windows.find((w: any) => w.type === "seven_day").utilization).toBeCloseTo(0.82)
  expect(listed.fetchedAt).toBe(refreshed.usage.fetchedAt)
  setSystemTime(new Date(Date.now() + 120_000))
  expect((await entry()).fetchedAt).toBe(listed.fetchedAt)
  expect(sent).toHaveLength(1)
})

test("a banked reset is redeemed with it once, and the list shows the windows empty", async () => {
  await push(Date.now() + 3_600_000)
  await call("POST", "/profiles/lent/usage/refresh")
  sent = []
  expect(await (await redeem()).json()).toMatchObject({ result: "reset", replayed: false })
  expect(sent.map(r => [r.method, r.bearer])).toEqual([["GET", `Bearer ${PUSHED}`], ["POST", `Bearer ${PUSHED}`]])
  expect(await (await redeem()).json()).toMatchObject({ result: "reset", replayed: true })
  expect(sent).toHaveLength(2)
  const listed = await entry()
  expect(listed.windows.map((w: any) => w.utilization)).toEqual([0, 0])
  expect(listed.bankedResets.grants[0].resetsLeft).toBe(0)
})

test("nothing is sent once the access has run out, and an earlier outcome is still told", async () => {
  await push(Date.now() + 60_000)
  expect((await redeem("Request-0")).status).toBe(200)
  sent = []
  setSystemTime(new Date(Date.now() + 61_000))
  const refused = await redeem()
  expect(refused.status).toBe(503)
  expect(await refused.json()).toMatchObject({ code: "access_expired", indeterminate: false, replayed: false })
  expect(await (await redeem("Request-0")).json()).toMatchObject({ result: "reset", replayed: true })
  const read = await (await call("POST", "/profiles/lent/usage/refresh")).json() as any
  expect(read.refreshed).toBe(false)
  expect(read.note).toContain("has run out")
  expect(sent).toEqual([])
})

test("without any stored login it is refused as well, and nothing is sent", async () => {
  rmSync(join(root, "lent", ".credentials.json"))
  await push(Date.now() + 60_000)
  setSystemTime(new Date(Date.now() + 61_000))
  const refused = await redeem()
  expect(refused.status).toBe(503)
  expect(await refused.json()).toMatchObject({ code: "no_token", indeterminate: false })
  expect(sent).toEqual([])
})

test("a login of its own goes first", async () => {
  writeFileSync(join(root, "lent", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-own", refreshToken: "synthetic-refresh", expiresAt: Date.now() + 8 * 3_600_000 } }), { mode: 0o600 })
  await push(Date.now() + 3_600_000)
  await call("POST", "/profiles/lent/usage/refresh")
  await redeem()
  expect(new Set(sent.map(r => r.bearer))).toEqual(new Set(["Bearer synthetic-own"]))
})
