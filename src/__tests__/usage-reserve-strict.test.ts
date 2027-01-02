/**
 * A strict usage reserve on a Claude profile nobody has read yet, over HTTP:
 * every route has the profile read first, with its own login or with the
 * access another Meridian pushes, and goes there only where that shows room.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assistantMessage, withMockSdkSessionId } from "./helpers"
import { installLoggerMock } from "./loggerMock"
import { createOwnedCredentialStore, installModelsMock } from "./modelsMock"
import { installSdkMock } from "./sdkMock"

let served: string[] = []
/** The profile behind each config root a child is started with: its own, or the one kept for pushed access. */
let roots: Map<string, string>
installSdkMock(() => ({
  query: (params: { prompt: string | AsyncIterable<unknown>; options?: { env?: Record<string, string> } }) => (async function* () {
    served.push(roots.get(params.options?.env?.CLAUDE_CONFIG_DIR ?? "") ?? "unknown")
    if (typeof params.prompt !== "string") await Array.fromAsync(params.prompt)
    yield withMockSdkSessionId(assistantMessage([{ type: "text", text: "ok" }]), params.options)
  })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "usage-reserve-strict.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_context: unknown, run: () => unknown) => run() }))
installModelsMock(() => ({ getClaudeAuthStatusAsync: async () => ({ loggedIn: true, subscriptionType: "max" }) }))

const tokens = await import("../proxy/tokenRefresh")
const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { resetActiveProfile } = await import("../proxy/profiles")
const { resetOAuthUsageCache } = await import("../proxy/oauthUsage")
const { rateLimitStore } = await import("../proxy/rateLimitStore")
const { setSessionStoreDir } = await import("../proxy/sessionStore")
const { REFUSAL_READ_WAIT_MS } = await import("../proxy/pushedUsageReads")
const { ensureTokenRouteSecret, TOKEN_ROUTE_SECRET_HEADER } = await import("../proxy/tokenRouteSecret")

const DAY = 86_400_000
const clock = Date.now
const MANAGED_ENV = ["MERIDIAN_CONFIG_DIR", "MERIDIAN_SESSION_STORE_DIR", "MERIDIAN_TEST_DISABLE_SDK_PROCESS_GATE", "MERIDIAN_CREDENTIALS_READONLY", "MERIDIAN_ROUTING", "MERIDIAN_PROFILE_ORDER", "MERIDIAN_API_KEY"] as const

type App = ReturnType<typeof createProxyServer>["app"]
type Week = { readonly used: number; readonly endsInMs: number | null } | "unreadable" | "silent"
let root: string
let saved: ReadonlyArray<string | undefined>
let ahead: number
let week: Week
let reads: string[]
let silence: PromiseWithResolvers<Response>
let proxy: ReturnType<typeof createProxyServer>

const post = (path: string, body: unknown, headers: Record<string, string> = {}) => proxy.app.fetch(new Request(`http://localhost${path}`, {
  method: "POST", headers: { host: "localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(body),
}), { incoming: { socket: { remoteAddress: "127.0.0.1" } } })
const put = async (body: unknown) => {
  expect((await proxy.app.fetch(new Request("http://localhost/settings/api/routing", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }))).status).toBe(200)
}
const MESSAGE = { model: "claude-sonnet-4-6", max_tokens: 32, stream: false, messages: [{ role: "user", content: "work" }] }
const work = (headers: Record<string, string> = {}) => post("/v1/messages", MESSAGE, headers)
const tier = async (name: "prioritized" | "unrestricted") => {
  const observedAt = Date.now()
  await put({ routingLoanerTiers: { version: 1, pools: { anthropic: { observedAt, validUntil: observedAt + 120_000, profiles: ["kept", "other"], prioritized: ["kept"], unrestricted: ["kept"] } } } })
  return post("/loaner-tiers/v1/v1/messages", MESSAGE, { "x-meridian-loaner-tier": name })
}

async function start(access: "own" | "pushed", settings: Record<string, unknown> = {}): Promise<App> {
  const profiles = ["kept", "other"].map(id => ({ id, type: "claude-max" as const, claudeConfigDir: join(root, id) }))
  for (const { id, claudeConfigDir } of profiles) {
    mkdirSync(claudeConfigDir)
    writeFileSync(join(claudeConfigDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: access === "own"
      ? { accessToken: `synthetic-${id}`, refreshToken: `synthetic-grant-${id}`, expiresAt: Date.now() + DAY, subscriptionType: "max" }
      : { accessToken: "", refreshToken: "" } }), { mode: 0o600 })
    roots.set(claudeConfigDir, id)
    roots.set(join(root, "injected-claude", createHash("sha256").update(id).digest("hex")), id)
  }
  proxy = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles, defaultProfile: "kept" })
  if (access === "pushed") {
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    expect((await post("/profiles/injected-tokens", { version: 1, generatedAt: new Date().toISOString(), source: "synthetic-master", chatgpt: [],
      claude: profiles.map(({ id }) => ({ id, accessToken: `synthetic-${id}`, expiresAt: Date.now() + DAY })) }, { [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() })).status).toBe(200)
  }
  await put({ usageReserves: { kept: { seven_day: { floor: 25, ceiling: 25 }, strict: true } }, profileOrder: ["kept", "other"], ...settings })
  return proxy.app
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "meridian-strict-reserve-"))
  saved = MANAGED_ENV.map(key => process.env[key])
  for (const key of MANAGED_ENV) delete process.env[key]
  process.env.MERIDIAN_CONFIG_DIR = root
  process.env.MERIDIAN_SESSION_STORE_DIR = join(root, "sessions")
  setSessionStoreDir(process.env.MERIDIAN_SESSION_STORE_DIR)
  roots = new Map()
  served = []
  reads = []
  ahead = 0
  silence = Promise.withResolvers()
  week = { used: 1, endsInMs: 3 * DAY }
  Date.now = () => clock() + ahead
  resetOAuthUsageCache()
  rateLimitStore.clear()
  resetActiveProfile()
  await clearSessionCache()
  tokens.setCredentialStorePlatformForTests("linux")
  spyOn(tokens, "createPlatformCredentialStore").mockImplementation(options =>
    options?.claudeConfigDir ? createOwnedCredentialStore(root, options.claudeConfigDir) : { read: async () => null, write: async () => false })
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.endsWith("/api/oauth/profile")) return Response.json({ organization: { uuid: "11111111-1111-4111-8111-111111111111" } })
    if (url.endsWith("/reset_rate_limits")) return Response.json({ result: "reset", resets_left: 0, cleared: ["five_hour", "seven_day"] })
    if (!url.includes("/api/oauth/usage")) return new Response("{}", { status: 503 })
    const id = new Headers(init?.headers).get("authorization")?.replace("Bearer synthetic-", "") ?? ""
    reads.push(id)
    const said: Week = id === "kept" ? week : { used: 60, endsInMs: 3 * DAY }
    if (said === "silent") return silence.promise
    return said === "unreadable" ? new Response("{}", { status: 503 }) : Response.json({
      five_hour: { utilization: 0, resets_at: null },
      seven_day: { utilization: said.used, resets_at: said.endsInMs === null ? null : new Date(Date.now() + said.endsInMs).toISOString() },
    })
  }, { preconnect: () => {} }) as typeof fetch)
})

afterEach(async () => {
  silence.resolve(new Response("{}", { status: 503 }))
  await proxy.closeBackend?.()
  Date.now = clock
  spyOn(globalThis, "fetch").mockRestore()
  spyOn(tokens, "createPlatformCredentialStore").mockRestore()
  tokens.setCredentialStorePlatformForTests(null)
  setSessionStoreDir(null)
  resetOAuthUsageCache()
  rateLimitStore.clear()
  resetActiveProfile()
  MANAGED_ENV.forEach((key, i) => {
    const value = saved[i]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
  rmSync(root, { recursive: true, force: true })
})

const ROUTES: Record<string, { readonly refused: number; readonly go: () => Promise<Response> }> = {
  warm: { refused: 429, go: async () => post("/profiles/kept/warm", {}) },
  pin: { refused: 429, go: async () => work({ "x-meridian-profile": "kept" }) },
  unrestricted: { refused: 503, go: () => tier("unrestricted") },
  prioritized: { refused: 503, go: () => tier("prioritized") },
  "work for the active account": { refused: 200, go: async () => work() },
  "pool work": { refused: 200, go: async () => { await put({ routing: "priority" }); return work() } },
  "a session placed by room": { refused: 200, go: async () => { await put({ routing: "active+priority" }); return work({ "x-opencode-session": "ses_placed" }) } },
}

describe.each(["own", "pushed"] as const)("a strict reserve on a Claude profile nobody has read yet (%s access)", access => {
  for (const [route, { refused, go }] of Object.entries(ROUTES)) {
    it(`has it read first and keeps ${route} off a profile at its limit`, async () => {
      week = { used: 25, endsInMs: 3 * DAY }
      await start(access)
      const response = await go()
      await response.text()
      expect(response.status).toBe(refused)
      expect(served).not.toContain("kept")
      expect(reads.filter(id => id === "kept")).toHaveLength(1)
    })

    it.each([["below its limit", 10, 3 * DAY], ["whose week has not started", 0, null]] as const)(`lets ${route} use a profile %s`, async (_name, used, endsInMs) => {
      week = { used, endsInMs }
      await start(access)
      const response = await go()
      await response.text()
      expect(response.status).toBe(200)
      expect(served).toEqual(["kept"])
    })

    it(`keeps ${route} off a profile whose usage cannot be read`, async () => {
      week = "unreadable"
      await start(access)
      const response = await go()
      await response.text()
      expect(response.status).toBe(refused)
      expect(served).not.toContain("kept")
    })
  }

  it("says that the usage could not be read and invites the same request again", async () => {
    week = "unreadable"
    await start(access)
    const pinned = await ROUTES.pin!.go()
    expect(pinned.headers.get("retry-after")).toBe("60")
    expect(await pinned.json()).toMatchObject({ error: { message: expect.stringContaining("could not be read"), recovery: { kind: "retry", retry_at: null, reason: "usage_unread" } } })
    await put({ routing: "priority", usageReserves: Object.fromEntries(["kept", "other"].map(id => [id, { seven_day: { floor: 25, ceiling: 25 }, strict: true }])) })
    const pool = await work({ "x-meridian-route-refusal": "1", "x-request-id": crypto.randomUUID() })
    expect(pool.status).toBe(429)
    const { error } = await pool.json() as { error: Record<string, unknown> }
    expect(error).toMatchObject({ code: "no_routable_account", recovery: { kind: "retry", retry_at: null, reason: "usage_unread" } })
    // Nothing proves the pool out of capacity, so no client may leave it for another provider.
    expect(error.route_refusal).toBeUndefined()
    expect(served).toEqual([])
    // One failed read is not repeated for every request.
    expect(reads).toEqual(["kept", "other"])
  })

  it("does not take an old reading for room, and has it read again", async () => {
    await start(access)
    expect((await ROUTES.warm!.go()).status).toBe(200)
    week = { used: 30, endsInMs: 3 * DAY }
    ahead = 7 * 60_000
    expect((await ROUTES.warm!.go()).status).toBe(429)
    expect(served).toEqual(["kept"])
  })
})

it("waits for a reading only so long", async () => {
  week = "silent"
  await start("own")
  const startedAt = performance.now()
  expect((await ROUTES.pin!.go()).status).toBe(429)
  expect(performance.now() - startedAt).toBeLessThan(REFUSAL_READ_WAIT_MS + 2_000)
  expect(served).toEqual([])
}, 10_000)

it("is passed by a person's force alone, unread as it is", async () => {
  week = "unreadable"
  await start("own", { allowForcingForbiddenProfile: true })
  const activate = (force: boolean) => post("/profiles/active", { profile: "kept", ...(force ? { force } : {}) }, { origin: "http://localhost" })
  expect(await (await activate(false)).json()).toMatchObject({ code: "usage_reserve", error: expect.stringContaining("could not be read") })
  expect((await activate(true)).status).toBe(200)
  expect((await tier("unrestricted")).status).toBe(200)
  expect(served).toEqual(["kept"])
})

it("is activated once its reading shows room", async () => {
  await start("own", { routingManagedExcludedProfiles: [] })
  expect((await post("/profiles/active", { profile: "kept" })).status).toBe(200)
  expect(reads).toEqual(["kept"])
})

it("is read for a question about its tier, which finds it closed until then", async () => {
  await start("own")
  const observedAt = Date.now()
  await put({ routingLoanerTiers: { version: 1, pools: { anthropic: { observedAt, validUntil: observedAt + 120_000, profiles: ["kept", "other"], prioritized: ["kept"], unrestricted: ["kept"] } } } })
  const ask = async () => await (await proxy.app.fetch(new Request("http://localhost/profiles/route-availability?provider=claude&model=claude-sonnet-4-6&variant=high&loaner_tier=unrestricted"))).json() as { available: boolean; reason?: string }
  expect(await ask()).toMatchObject({ available: false, reason: "account_excluded" })
  const deadline = AbortSignal.timeout(5_000)
  while ((await ask()).reason === "account_excluded") {
    if (deadline.aborted) throw new Error("never read")
    await new Promise(resolve => setImmediate(resolve))
  }
  expect(reads).toEqual(["kept"])
  expect(served).toEqual([])
})

it("does not take the zeros assumed after a redeemed reset for a reading", async () => {
  week = { used: 30, endsInMs: 3 * DAY }
  await start("own")
  expect((await ROUTES.pin!.go()).status).toBe(429)
  expect(await (await post("/v1/usage/quota/reset", { profile: "kept", grantId: "grant_1", requestId: "Request-1" })).json()).toMatchObject({ result: "reset" })
  week = "unreadable"
  ahead = 3 * 60_000
  expect(await (await ROUTES.pin!.go()).json()).toMatchObject({ error: { recovery: { reason: "usage_unread" } } })
  week = { used: 0, endsInMs: null }
  ahead = 6 * 60_000
  expect((await ROUTES.pin!.go()).status).toBe(200)
})

it("does not make /health call the only account closed before anybody has read it", async () => {
  await start("own", { routingManagedExcludedProfiles: ["other"] })
  const health = async () => await (await proxy.app.fetch(new Request("http://localhost/health"))).json() as { claudeRoutability?: unknown }
  expect((await health()).claudeRoutability).toBeUndefined()
  week = { used: 30, endsInMs: 3 * DAY }
  expect((await ROUTES.pin!.go()).status).toBe(429)
  expect((await health()).claudeRoutability).toEqual({ status: "unavailable", reason: "no_routable_profile" })
})

it("leaves a reserve that is not strict as it was: nobody waits for a reading", async () => {
  week = "silent"
  await start("own")
  await put({ usageReserves: { kept: { seven_day: { floor: 25, ceiling: 25 } } } })
  expect((await ROUTES.pin!.go()).status).toBe(200)
  expect(served).toEqual(["kept"])
})
