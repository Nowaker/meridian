import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ProfileConfig } from "../proxy/profiles"
import type { CredentialStore, CredentialsFile } from "../proxy/tokenRefresh"
import { assistantMessage } from "./helpers"
import { installLoggerMock } from "./loggerMock"
import { installModelsMock } from "./modelsMock"
import { installSdkMock } from "./sdkMock"
import { ensureTokenRouteSecret, TOKEN_ROUTE_SECRET_HEADER } from "../proxy/tokenRouteSecret"

const work = { id: "capacity-work", claudeConfigDir: join(tmpdir(), "capacity-work") }
const other = { id: "capacity-other", claudeConfigDir: join(tmpdir(), "capacity-other") }
const witness = { status: "unavailable", reason: "no_routable_profile" }
const HOUR = 3_600_000
const credentials = new Map<string, CredentialsFile | null>()
type Refusal = { readonly bucket?: "seven_day" | "seven_day_opus"; readonly message: string }
const refusals = new Map<string, Refusal>()
let now = Date.now()
let authAnswer: { loggedIn: boolean } | null = { loggedIn: true }
let authChecks: Array<string | undefined> = []
let sdkCalls = 0

installModelsMock(() => ({
  getClaudeAuthStatusAsync: async (profileId?: string) => { authChecks.push(profileId); return authAnswer },
}))
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn() }))
installSdkMock(() => ({
  query: ({ options }: { options?: { env?: Record<string, string | undefined> } }) => (async function* () {
    sdkCalls++
    const refusal = refusals.get(options?.env?.CLAUDE_CONFIG_DIR ?? "")
    if (refusal) {
      if (refusal.bucket) yield { type: "rate_limit_event", rate_limit_info: {
        status: "rejected", rateLimitType: refusal.bucket, resetsAt: now + HOUR,
      } }
      throw new Error(refusal.message)
    }
    yield assistantMessage([{ type: "text", text: "synthetic reply" }])
  })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "proxy-health-claude-routability.test.ts")

const { createProxyServer } = await import("../proxy/server")
const { resetActiveProfile } = await import("../proxy/profiles")
const { rateLimitStore } = await import("../proxy/rateLimitStore")
const tokens = await import("../proxy/tokenRefresh")
const { getSetting, setSetting } = await import("../settings")
const { configPath } = await import("../configDir")
const { rmSync } = await import("node:fs")

const EXCLUSIONS = "routingManagedExcludedProfiles"
const realNow = Date.now
const makeStore = (dir?: string): CredentialStore => ({
  refreshKey: dir,
  read: async () => dir ? credentials.get(dir) ?? null : null,
  write: async () => { throw new Error("Health fixture must not write credentials") },
})
let restoreFixture: (() => void) | undefined

beforeEach(() => {
  now = realNow()
  authAnswer = { loggedIn: true }
  authChecks = []
  sdkCalls = 0
  refusals.clear()
  credentials.clear()
  for (const profile of [work, other]) {
    credentials.set(profile.claudeConfigDir, { claudeAiOauth: {
      accessToken: `synthetic-${profile.id}`, refreshToken: `synthetic-refresh-${profile.id}`, expiresAt: now + 24 * HOUR,
    } })
  }
  resetActiveProfile()
  rateLimitStore.clear()
  const originalExclusions = getSetting(EXCLUSIONS)
  const originalRouting = process.env.MERIDIAN_ROUTING
  const originalExtraUsage = process.env.MERIDIAN_CLAUDE_EXTRA_USAGE
  const originalChatGpt = process.env.MERIDIAN_CHATGPT_CREDENTIALS
  const originalReadOnly = process.env.MERIDIAN_CREDENTIALS_READONLY
  process.env.MERIDIAN_CHATGPT_CREDENTIALS = "off"
  process.env.MERIDIAN_ROUTING = "active"
  delete process.env.MERIDIAN_CLAUDE_EXTRA_USAGE
  delete process.env.MERIDIAN_CREDENTIALS_READONLY
  setSetting(EXCLUSIONS, [])
  const clock = spyOn(Date, "now").mockImplementation(() => now)
  const store = spyOn(tokens, "createPlatformCredentialStore").mockImplementation(options => makeStore(options?.claudeConfigDir))
  const refuseNetwork = () => { throw new Error("Unexpected network in health fixture") }
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => refuseNetwork(), { preconnect: refuseNetwork }))
  restoreFixture = () => {
    network.mockRestore()
    store.mockRestore()
    clock.mockRestore()
    setSetting(EXCLUSIONS, originalExclusions)
    for (const [key, value] of [["MERIDIAN_ROUTING", originalRouting], ["MERIDIAN_CLAUDE_EXTRA_USAGE", originalExtraUsage],
      ["MERIDIAN_CHATGPT_CREDENTIALS", originalChatGpt], ["MERIDIAN_CREDENTIALS_READONLY", originalReadOnly]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(configPath("injected-tokens.json"), { force: true })
    rateLimitStore.clear()
    resetActiveProfile()
  }
})
afterEach(() => restoreFixture?.())

function createApp(profiles: ProfileConfig[] = [work, other]) {
  return createProxyServer({ silent: true, profiles, defaultProfile: profiles[0]?.id }).app
}
type TestApp = ReturnType<typeof createApp>

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function health(app: TestApp) {
  const response = await app.fetch(new Request("http://localhost/health"))
  const body: unknown = await response.json()
  if (!isJsonObject(body)) throw new Error("Expected /health to return a JSON object")
  return { status: response.status, body }
}

async function refuse(app: TestApp, profile: typeof work, failure: Refusal, model = "claude-sonnet-4-6") {
  refusals.set(profile.claudeConfigDir, failure)
  const res = await app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-meridian-profile": profile.id },
    body: JSON.stringify({ model, max_tokens: 100, messages: [{ role: "user", content: "fixture refusal" }] }),
  }))
  expect(res.status).toBe(429)
  await res.text()
}

const weekly = { bucket: "seven_day", message: "You've hit your weekly limit" } as const

test("active reports a future weekly refusal even beside a healthy nonselected profile", async () => {
  const app = createApp()
  await refuse(app, work, weekly)
  authChecks = []
  const priorCalls = sdkCalls

  const result = await health(app)

  expect(result.status).toBe(200)
  expect(result.body).toMatchObject({ status: "healthy", auth: { loggedIn: true, credentialSource: "own" }, claudeLogins: { dead: [] } })
  expect(result.body.claudeRoutability).toEqual(witness)
  expect(authChecks).toEqual([work.id])
  expect(sdkCalls).toBe(priorCalls)
})

test.each(["own", "unknown", "injected", "expired writable", "expired read-only", "missing", "excluded", "spent"] as const)(
  "active+priority judges the alternate's %s evidence without changing health status",
  async alternate => {
    process.env.MERIDIAN_ROUTING = "active+priority"
    const expired = alternate === "expired writable" || alternate === "expired read-only"
    if (alternate === "unknown" || expired) credentials.set(other.claudeConfigDir, null)
    if (alternate === "missing" || alternate === "injected") credentials.set(other.claudeConfigDir, {
      claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0 },
    })
    if (alternate === "excluded") setSetting(EXCLUSIONS, [other.id])
    const app = createApp()
    const injectionLifetime = expired ? 60_000 : HOUR
    if (alternate === "injected" || expired) {
      const push = await app.fetch(new Request("http://127.0.0.1/profiles/injected-tokens", {
        method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() },
        body: JSON.stringify({ version: 1, generatedAt: new Date(now).toISOString(), claude: [
          { id: other.id, accessToken: "synthetic-injected", expiresAt: now + injectionLifetime },
        ], chatgpt: [] }),
      }), { incoming: { socket: { remoteAddress: "127.0.0.1" } } })
      expect(push.status).toBe(200)
      expect(await push.json()).toMatchObject({ accepted: { claude: [other.id] } })
    }
    await refuse(app, work, weekly)
    if (alternate === "spent") await refuse(app, other, weekly)
    if (expired) now += injectionLifetime + 1
    if (alternate === "expired read-only") process.env.MERIDIAN_CREDENTIALS_READONLY = "1"

    const result = await health(app)

    expect(result.status).toBe(200)
    expect(result.body.status).toBe("healthy")
    expect(result.body.claudeRoutability).toEqual(["missing", "excluded", "spent", "expired read-only"].some(v => v === alternate) ? witness : undefined)
  },
)

test.each(["generic", "model-only", "expired", "unverified", "overflow", "changed login"] as const)(
  "active does not infer account-wide inability from %s evidence",
  async scenario => {
    const app = createApp()
    if (scenario === "generic") await refuse(app, work, { message: "You've hit your limit" })
    else if (scenario === "model-only") await refuse(app, work, {
      bucket: "seven_day_opus", message: "You've hit your limit",
    }, "claude-opus-4-6")
    else if (scenario === "unverified") authAnswer = null
    else {
      await refuse(app, work, weekly)
      if (scenario === "expired") now += HOUR + 1
      if (scenario === "overflow") rateLimitStore.record(work.id, {
        status: "allowed", rateLimitType: "overage", isUsingOverage: true, resetsAt: now + HOUR,
      })
      if (scenario === "changed login") credentials.set(work.claudeConfigDir, { claudeAiOauth: {
        accessToken: "synthetic-replacement", refreshToken: "synthetic-replacement-refresh", expiresAt: now + 24 * HOUR,
      } })
    }

    const result = await health(app)

    expect(result.status).toBe(200)
    expect(result.body.claudeRoutability).toBeUndefined()
    if (scenario === "unverified") expect(result.body.auth).toMatchObject({ loggedIn: null, loginState: "unverified" })
  },
)

test("setup-token access stays healthy and does not inherit subscription routability", async () => {
  const app = createApp([{ id: work.id, oauthToken: "synthetic-setup-token" }])

  const result = await health(app)

  expect(result.status).toBe(200)
  expect(result.body).toMatchObject({ status: "healthy", auth: { loggedIn: true, loginState: "authenticated", credentialSource: "own" } })
  expect(result.body.claudeRoutability).toBeUndefined()
})
