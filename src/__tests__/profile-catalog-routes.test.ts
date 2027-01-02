import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as organizations from "../proxy/organizationName"
import { enableDiskProfileDiscovery, resetActiveProfile, resetDiskProfileDiscovery } from "../proxy/profiles"
import { createProxyServer } from "../proxy/server"
import * as tokens from "../proxy/tokenRefresh"
import { createOwnedCredentialStore, installModelsMock } from "./modelsMock"
import { installSdkMock } from "./sdkMock"
import { saveSettings } from "../settings"
import { ensureTokenRouteSecret, TOKEN_ROUTE_SECRET_HEADER } from "../proxy/tokenRouteSecret"
import type { AccessTokenPush } from "../proxy/injectedAccessTokens"

const seatId = "user-fixture__ws-catalog"
const claudeSecret = "claude-access-catalog-sentinel"
const claudeRefresh = "claude-refresh-catalog-sentinel"
const gptRefresh = "gpt-refresh-catalog-sentinel"
const apiKey = "api-key-catalog-sentinel"
const setupToken = "setup-token-catalog-sentinel"
const chatGptToken = `synthetic.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } })).toString("base64url")}.catalog-token-sentinel`
const expiresAt = Date.UTC(2035, 0, 1)
const credential = { claudeAiOauth: { accessToken: claudeSecret, refreshToken: claudeRefresh, expiresAt,
  refreshTokenExpiresAt: expiresAt, subscriptionType: "max", rateLimitTier: "default_claude_max_20x" } }
const account = { accountUserId: seatId, accountId: "ws-catalog", email: "local-chatgpt@example.test", accessToken: chatGptToken,
  refreshToken: gptRefresh, expiresAt, tokenRotatedAt: null, exchangeStartedAt: null,
  renewals: [{ at: 42, outcome: "rotated" }] }
const claudeSlot = { id: "team", type: "claude-max", aliases: ["old-team"], email: "imported@example.test",
  organizationName: "Imported Org", accountUuid: "imported-account", organizationUuid: "imported-org",
  subscriptionType: "pro", rateLimitTier: "default_claude_pro", planLabel: "Personal Pro" }
const chatGptSlot = { name: "chat-seat", aliases: ["old-seat"], accountUserId: seatId, accountId: "ws-catalog", email: "imported-chatgpt@example.test", planLabel: "Business Premium" }
const payload = { version: 1, generatedAt: "2026-12-07T12:00:00Z", hostname: "fixture", claude: [claudeSlot], chatgpt: [chatGptSlot] }
const keyList = ["MERIDIAN_CONFIG_DIR", "MERIDIAN_CHATGPT_CREDENTIALS", "MERIDIAN_CHATGPT_STORE_PATH", "MERIDIAN_CREDENTIALS_READONLY", "MERIDIAN_API_KEY", "MERIDIAN_ALLOWED_HOSTS"] as const
let savedEnv: Map<string, string | undefined>
let root: string
let localAuthEmail: string | undefined
let statusChecks: number
let restore: () => void

installSdkMock(() => ({ query: () => { throw new Error("Catalog must not call a model") } }))
installModelsMock(() => ({ getClaudeAuthStatusAsync: async () => {
  statusChecks++
  return localAuthEmail ? { loggedIn: true, email: localAuthEmail, subscriptionType: "max" } : { loggedIn: false }
} }))

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "meridian-profile-catalog-"))
  savedEnv = new Map(keyList.map(key => [key, process.env[key]]))
  Object.assign(process.env, { MERIDIAN_CONFIG_DIR: root, MERIDIAN_CHATGPT_STORE_PATH: join(root, "chatgpt-accounts.json"), MERIDIAN_CHATGPT_CREDENTIALS: "owned" })
  delete process.env.MERIDIAN_API_KEY
  delete process.env.MERIDIAN_CREDENTIALS_READONLY
  localAuthEmail = undefined
  statusChecks = 0
  enableDiskProfileDiscovery()
  resetActiveProfile()
  tokens.setCredentialStorePlatformForTests("linux")
  const store = spyOn(tokens, "createPlatformCredentialStore").mockImplementation(opts => createOwnedCredentialStore(root, opts?.claudeConfigDir))
  const refresh = spyOn(organizations, "refreshOrganizationNameSoon").mockImplementation(() => undefined)
  restore = () => { store.mockRestore(); refresh.mockRestore() }
})

afterEach(() => {
  restore()
  resetActiveProfile()
  resetDiskProfileDiscovery()
  tokens.setCredentialStorePlatformForTests(null)
  tokens.resetAuthRenewalCache()
  for (const [key, value] of savedEnv) if (value === undefined) delete process.env[key]; else process.env[key] = value
  rmSync(root, { recursive: true, force: true })
})

const loopback = { incoming: { socket: { remoteAddress: "127.0.0.1" } } }
const makeApp = () => createProxyServer({ silent: true }).app
type App = ReturnType<typeof makeApp>

function importCatalog(app: App, data: unknown = payload, headers: Record<string, string> = {}, host = "127.0.0.1:3899", addressing = loopback) {
  return app.fetch(new Request(`http://${host}/profiles/catalog/import`, {
    method: "POST", headers: { host, "content-type": "application/json", ...headers }, body: JSON.stringify(data),
  }), addressing)
}

async function list(app: App): Promise<{ profiles: { id: string; catalogPlaceholder?: boolean }[] }> {
  const response = await app.fetch(new Request("http://localhost/profiles/list"))
  expect(response.status).toBe(200)
  return await response.json() as { profiles: { id: string; catalogPlaceholder?: boolean }[] }
}

function plantClaude(dir: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify(credential))
}

function plantChatGpt(overrides: Partial<Omit<typeof account, "exchangeStartedAt">> & { exchangeStartedAt?: number } = {}) {
  writeFileSync(join(root, "chatgpt-accounts.json"), JSON.stringify({ version: 1, accounts: [{ ...account, ...overrides }] }))
}

test("GET exports only cached identity and plan even when local stores contain credentials and histories", async () => {
  const claudeConfigDir = join(root, "live-work")
  plantClaude(claudeConfigDir)
  plantChatGpt()
  organizations.rememberOrganization("work", { email: "live@example.test", name: "Local Org", accountUuid: "local-account", organizationUuid: "local-org" }, expiresAt)
  saveSettings({ chatGptProfileNames: { [seatId]: "chat-seat" }, chatGptProfileAliases: { [seatId]: ["old-seat"] }, profileOrder: ["chat-seat", "work"] })
  const { app } = createProxyServer({ profiles: [{ id: "work", claudeConfigDir, aliases: ["old-work"] },
    { id: "api", type: "api", apiKey }, { id: "setup", oauthToken: setupToken }], silent: true })

  const response = await app.fetch(new Request("http://localhost/profiles/catalog"))
  const json = await response.text()
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  expect(JSON.parse(json)).toMatchObject({ version: 1, generatedAt: expect.any(String), hostname: expect.any(String),
    claude: [{ id: "api", type: "api" }, { id: "setup", type: "oauth-token" }, { id: "work", type: "claude-max", aliases: ["old-work"],
      email: "live@example.test", organizationName: "Local Org", accountUuid: "local-account", organizationUuid: "local-org",
      subscriptionType: "max", rateLimitTier: "default_claude_max_20x", planLabel: "Personal Max" }],
    chatgpt: [{ name: "chat-seat", aliases: ["old-seat"], accountUserId: seatId, accountId: "ws-catalog", email: account.email, planLabel: "Personal Plus" }],
  })
  for (const forbidden of [claudeSecret, claudeRefresh, apiKey, setupToken, chatGptToken, gptRefresh,
    "expiresAt", "renewals", "profileOrder", "allowanceWeight", "credentialMark", "claudeConfigDir"]) expect(json).not.toContain(forbidden)
  expect(statusChecks).toBe(0)
})

test("POST creates signed-out slots once and leaves absent local profiles alone", async () => {
  writeFileSync(join(root, "profiles.json"), JSON.stringify([{ id: "local-only", claudeConfigDir: join(root, "local-only") }]))
  const app = makeApp()
  const data = { ...payload,
    claude: [{ ...claudeSlot, oauthToken: "stray-token", claudeConfigDir: "/do-not-use" }],
    chatgpt: [{ ...chatGptSlot, refreshToken: "stray-refresh", usage: { limit: 42 } }],
  }
  const first = await importCatalog(app, data)
  const refs = [{ provider: "claude", id: claudeSlot.id }, { provider: "chatgpt", id: chatGptSlot.name }]
  const localOnly = [{ provider: "claude", id: "local-only" }]
  expect(first.status).toBe(200)
  expect(await first.json()).toEqual({ created: refs, updated: [], unchanged: [], localOnly, refused: [] })
  const file = join(root, "profile-catalog.json")
  const before = statSync(file)
  expect(before.mode & 0o777).toBe(0o600)
  expect(readFileSync(file, "utf8")).not.toMatch(/stray-|do-not-use|"usage"/)
  const second = await importCatalog(app, { ...data, generatedAt: "2026-12-07T13:00:00Z" })
  expect(await second.json()).toEqual({ created: [], updated: [], unchanged: refs, localOnly, refused: [] })
  expect(statSync(file).ino).toBe(before.ino)
  expect(readdirSync(join(root, "profiles", claudeSlot.id))).toEqual([])
  expect(existsSync(join(root, "chatgpt-accounts.json"))).toBe(false)
  expect((await list(app)).profiles).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "local-only" }),
    expect.objectContaining({ id: "team", aliases: ["old-team"], loginState: "needs_login", email: claudeSlot.email,
      organizationName: claudeSlot.organizationName, planLabel: claudeSlot.planLabel, allowanceWeight: null }),
    expect.objectContaining({ id: "chat-seat", aliases: ["old-seat"], catalogPlaceholder: true, loggedIn: false, loginState: "needs_login",
      seat: seatId, planLabel: chatGptSlot.planLabel, email: chatGptSlot.email, isActive: false, duplicateOf: [], duplicateBasis: null,
      owner: expect.objectContaining({ webSignIn: true }) }),
  ]))
})

test("live facts replace cached Claude facts and a connected ChatGPT seat replaces its placeholder under the imported name", async () => {
  const app = makeApp()
  expect((await importCatalog(app)).status).toBe(200)
  plantClaude(join(root, "profiles", "team"))
  plantChatGpt()
  localAuthEmail = "old-cli@example.test"
  organizations.rememberOrganization("team", { name: "Own Org", email: "live@example.test", accountUuid: "local-account", organizationUuid: "local-org" }, expiresAt)

  const profiles = (await list(app)).profiles
  expect(profiles).toHaveLength(2)
  expect(profiles.find(p => p.id === "team")).toMatchObject({ loginState: "authenticated", accountUuid: "local-account",
    organizationName: "Own Org", email: "live@example.test", subscriptionType: "max", planLabel: "Personal Max" })
  expect(profiles.find(p => p.id === "chat-seat")).toMatchObject({ loggedIn: true, seat: seatId, email: account.email, planLabel: "Personal Plus", aliases: ["old-seat"] })
  expect(profiles.some(p => p.catalogPlaceholder)).toBe(false)

  const importedAgain = await importCatalog(app, { ...payload, chatgpt: [{ ...chatGptSlot, name: "proposed-rename", aliases: ["proposed-alias"] }] })
  expect(await importedAgain.json()).toMatchObject({ updated: [], unchanged: [{ provider: "claude", id: "team" }, { provider: "chatgpt", id: "chat-seat" }] })
  expect((await list(app)).profiles.map(p => p.id)).toEqual(["team", "chat-seat"])
})

test("POST does not accept a remote no-Origin client or a foreign web page", async () => {
  process.env.MERIDIAN_ALLOWED_HOSTS = "catalog.example.test"
  const app = makeApp()
  const nonLoopback = { incoming: { socket: { remoteAddress: "192.0.2.12" } } }
  const foreignPage = await importCatalog(app, payload, { origin: "https://elsewhere.example.test" })
  const remoteClient = await importCatalog(app, payload, {}, "catalog.example.test", nonLoopback)
  const spoofedLoopbackHost = await importCatalog(app, payload, {}, "127.0.0.1:3899", nonLoopback)
  const forwarded = await importCatalog(app, payload, { "x-forwarded-for": "192.0.2.12" })
  for (const refused of [foreignPage, remoteClient, spoofedLoopbackHost, forwarded]) {
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: "forbidden_origin" })
  }
  expect(existsSync(join(root, "profile-catalog.json"))).toBe(false)
  const sameOrigin = await importCatalog(app, payload, { origin: "https://catalog.example.test" }, "catalog.example.test", nonLoopback)
  expect(sameOrigin.status).toBe(200)
})

test("POST refuses read-only imports without any writes", async () => {
  process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
  const response = await importCatalog(makeApp())
  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({ code: "credentials_readonly" })
  for (const file of ["profiles.json", "profile-catalog.json", "settings.json"]) expect(existsSync(join(root, file))).toBe(false)
})

test("access token export admits only a direct loopback client and contains no refresh grants", async () => {
  const dir = join(root, "own")
  plantClaude(dir)
  plantChatGpt()
  saveSettings({ chatGptProfileNames: { [seatId]: "catalog-seat" } })
  const { app } = createProxyServer({ silent: true, profiles: [{ id: "own", claudeConfigDir: dir },
    { id: "key", type: "api", apiKey }, { id: "setup", oauthToken: setupToken }] })
  const fetchExport = (host: string, peer: string, headers: Record<string, string> = {}) => app.fetch(
    new Request(`http://${host}/profiles/access-tokens`, { headers: { host, [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret(), ...headers } }),
    { incoming: { socket: { remoteAddress: peer } } },
  )
  const response = await fetchExport("127.0.0.1:3899", "127.0.0.1")
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  const raw = await response.text()
  expect(JSON.parse(raw)).toMatchObject({ version: 1, generatedAt: expect.any(String),
    claude: [{ id: "own", accessToken: claudeSecret, expiresAt }],
    chatgpt: [{ name: "catalog-seat", accountUserId: seatId, accountId: account.accountId, email: account.email, accessToken: chatGptToken, expiresAt }],
  })
  expect(raw.includes(claudeRefresh) || raw.includes(gptRefresh) || raw.includes("refreshToken") || raw.includes(apiKey) || raw.includes(setupToken)).toBe(false)
  expect(statusChecks).toBe(0)
  for (const denied of [await fetchExport("localhost:3899", "192.0.2.1"), await fetchExport("untrusted.test", "127.0.0.1"),
    await fetchExport("localhost:3899", "127.0.0.1", { "x-forwarded-proto": "https" }),
    await fetchExport("localhost:3899", "127.0.0.1", { "sec-fetch-site": "same-origin" })]) {
    expect(denied.status).toBe(403)
  }
})

// A receiver refuses a whole push over one field it does not know, so the
// date is exported only to a caller that asks for it.
test("a seat nothing renews any more is exported while it serves, and its date travels to the receiver's card on request", async () => {
  plantChatGpt({ exchangeStartedAt: 1 })
  saveSettings({ chatGptProfileNames: { [seatId]: "catalog-seat" } })
  const exporter = createProxyServer({ silent: true, profiles: [] })
  const headers = { host: "127.0.0.1:3899", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() }
  const exported = async (query = "") => (await (await exporter.app.fetch(new Request(`http://127.0.0.1:3899/profiles/access-tokens${query}`, { headers }), loopback)).json()) as AccessTokenPush
  const plain = await exported()
  expect(plain.chatgpt).toEqual([{ name: "catalog-seat", accountUserId: seatId, accountId: account.accountId, email: account.email, accessToken: chatGptToken, expiresAt }])
  const asked = await exported("?sign_in_by=1")
  expect(asked.chatgpt).toEqual([{ ...plain.chatgpt[0]!, signInBy: expiresAt }])
  expect((await list(exporter.app)).profiles.find(entry => entry.id === "catalog-seat")).toMatchObject({ loginState: "authenticated", signInBy: expiresAt })

  plantChatGpt({ exchangeStartedAt: 1, expiresAt: 2 })
  expect((await exported()).chatgpt).toEqual([])

  rmSync(join(root, "chatgpt-accounts.json"))
  const receiver = createProxyServer({ silent: true, profiles: [] })
  const pushed = await receiver.app.fetch(new Request("http://127.0.0.1:3899/profiles/injected-tokens", { method: "POST", headers, body: JSON.stringify({ ...asked, source: "fixture-master" }) }), loopback)
  expect(await pushed.json()).toEqual({ accepted: { claude: [], chatgpt: ["catalog-seat"] }, ignored: [] })
  expect((await list(receiver.app)).profiles.find(entry => entry.id === "catalog-seat")).toMatchObject({ credentialSource: "injected", injectedSource: "fixture-master", signInBy: expiresAt })
})

function tokenRouteFixture(read: (owned: tokens.CredentialStore) => tokens.CredentialStore["read"]) {
  const dir = join(root, "own")
  plantClaude(dir)
  let authoritativeReads = 0
  restore()
  const store = spyOn(tokens, "createPlatformCredentialStore").mockImplementation(opts => {
    const owned = createOwnedCredentialStore(root, opts?.claudeConfigDir)
    return { ...owned, read: read(owned), readAuthoritative: () => { authoritativeReads++; return owned.read() } }
  })
  restore = () => store.mockRestore()
  const { app } = createProxyServer({ silent: true, profiles: [{ id: "own", claudeConfigDir: dir }] })
  const headers = { host: "127.0.0.1:3899", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() }
  return {
    authoritativeReads: () => authoritativeReads,
    exported: async () => await (await app.fetch(new Request("http://127.0.0.1:3899/profiles/access-tokens", { headers }), loopback)).json(),
    pushed: async () => await (await app.fetch(new Request("http://127.0.0.1:3899/profiles/injected-tokens", {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ version: 1, generatedAt: "2026-12-07T12:00:00Z", source: "fixture-master",
        claude: [{ id: "own", accessToken: "synthetic-injected-cache-fixture", expiresAt }], chatgpt: [] }),
    }), loopback)).json(),
  }
}

test("token export and push acceptance of a live own credential read only through the store's cache", async () => {
  const routes = tokenRouteFixture(owned => owned.read)
  expect(await routes.exported()).toMatchObject({ claude: [{ id: "own", accessToken: claudeSecret }] })
  expect(await routes.pushed()).toMatchObject({ ignored: [{ id: "own", reason: "own_credential" }] })
  expect(routes.authoritativeReads()).toBe(0)
})

test("push acceptance re-reads past a stale cached read before it takes an injection for the own profile", async () => {
  const staleCachedRead = { claudeAiOauth: { accessToken: "synthetic-stale-cached-access", refreshToken: "", expiresAt: 1 } }
  const routes = tokenRouteFixture(() => async () => staleCachedRead)
  expect(await routes.pushed()).toMatchObject({ ignored: [{ id: "own", reason: "own_credential" }] })
  expect(routes.authoritativeReads()).toBe(1)
})

test("a push saves only known, unexpired borrowed seats, then replaces the entire 0600 set", async () => {
  const own = join(root, "own")
  const borrowed = join(root, "borrowed")
  plantClaude(own)
  mkdirSync(borrowed)
  plantChatGpt()
  const { app } = createProxyServer({ silent: true, profiles: [{ id: "own", claudeConfigDir: own }, { id: "borrowed", claudeConfigDir: borrowed }] })
  const push = (body: unknown) => app.fetch(new Request("http://127.0.0.1:3899/profiles/injected-tokens", {
    method: "POST", headers: { host: "127.0.0.1:3899", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() }, body: JSON.stringify(body),
  }), loopback)
  const token = { accessToken: "synthetic-injected-catalog-fixture", expiresAt }
  const empty = { version: 1, generatedAt: "2026-12-07T12:00:00Z", source: "fixture-master", claude: [], chatgpt: [] }
  const first = await push({ ...empty, claude: [{ id: "own", ...token }, { id: "borrowed", ...token }, { id: "missing", ...token },
    { id: "expired", ...token, expiresAt: 1 }], chatgpt: [
    { name: "master-own", accountUserId: seatId, accountId: "workspace", email: null, ...token },
    { name: "new-seat", accountUserId: "new-account", accountId: "workspace", email: null, ...token },
  ] })
  expect(first.status).toBe(200)
  expect(await first.json()).toEqual({ accepted: { claude: ["borrowed"], chatgpt: ["new-seat"] }, ignored: [
    { id: "own", reason: "own_credential" }, { id: "missing", reason: "unknown_profile" }, { id: "expired", reason: "expired" },
    { name: "master-own", reason: "own_credential" },
  ] })
  const path = join(root, "injected-tokens.json")
  expect(statSync(path).mode & 0o777).toBe(0o600)
  const loaded = (await list(app)).profiles
  expect(loaded.find(entry => entry.id === "borrowed")).toMatchObject({ credentialSource: "injected", injectedExpiresAt: expiresAt,
    injectedSource: "fixture-master", loggedIn: false, loginState: "needs_login" })
  expect(loaded.find(entry => entry.id === "new-seat")).toMatchObject({ credentialSource: "injected", loggedIn: false, loginState: "needs_login" })
  const exported = await app.fetch(new Request("http://127.0.0.1:3899/profiles/access-tokens", { headers: { host: "127.0.0.1:3899", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() } }), loopback)
  expect((await exported.text()).includes(token.accessToken)).toBe(false)
  expect((await push({ ...empty, claude: [{ id: "borrowed", ...token, refreshToken: "must-never-enter" }] })).status).toBe(400)
  expect((await push({ ...empty, source: "x".repeat(1_048_576) })).status).toBe(413)
  expect((await push(empty)).status).toBe(200)
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ claude: [], chatgpt: [] })
})

test("a read-only standby accepts and serves pushed access tokens but still writes no credential", async () => {
  const own = join(root, "own")
  const borrowed = join(root, "borrowed")
  plantClaude(own)
  mkdirSync(borrowed)
  process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
  const { app } = createProxyServer({ silent: true, profiles: [{ id: "own", claudeConfigDir: own }, { id: "borrowed", claudeConfigDir: borrowed }] })
  const token = { accessToken: "synthetic-injected-readonly-fixture", expiresAt }
  const pushed = await app.fetch(new Request("http://127.0.0.1:3899/profiles/injected-tokens", {
    method: "POST", headers: { host: "127.0.0.1:3899", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() },
    body: JSON.stringify({ version: 1, generatedAt: "2026-12-07T12:00:00Z", source: "fixture-master", chatgpt: [],
      claude: [{ id: "own", ...token }, { id: "borrowed", ...token }] }),
  }), loopback)

  expect(pushed.status).toBe(200)
  expect(await pushed.json()).toMatchObject({ accepted: { claude: ["borrowed"] }, ignored: [{ id: "own", reason: "own_credential" }] })
  expect((await list(app)).profiles.find(entry => entry.id === "borrowed")).toMatchObject({ credentialSource: "injected", injectedExpiresAt: expiresAt })
  expect(await tokens.createPlatformCredentialStore({ claudeConfigDir: borrowed }).write(credential)).toBe(false)
  // The master's loaner tiers come along, and hold while the master is out of reach.
  const routing = (init?: RequestInit) => app.fetch(new Request("http://127.0.0.1:3899/settings/api/routing", init), loopback)
  const observedAt = Date.now() - 60 * 60_000
  const relayed = await routing({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
    routingManagedExcludedProfiles: ["borrowed"],
    routingLoanerTiers: { version: 1, pools: { anthropic: { observedAt, validUntil: observedAt + 8 * 60 * 60_000,
      profiles: ["own", "borrowed"], prioritized: [], unrestricted: ["borrowed"], relievedBaselineLoanerIds: ["borrowed"] } } },
  }) })
  expect(relayed.status).toBe(200)
  expect(await (await routing()).json()).toMatchObject({
    capabilities: expect.arrayContaining(["loaner-routing-tiers-relayed-v1"]),
    routingLoanerTiers: { pools: { anthropic: { observedAt, unrestricted: ["borrowed"] } } },
  })
  expect(existsSync(join(borrowed, ".credentials.json"))).toBe(false)
  // The master's profile list comes with its tokens: without a slot here, a pushed token for a new account is ignored.
  const imported = await importCatalog(app)
  expect(imported.status).toBe(200)
  const created = (await imported.json() as { created: { provider: string; id: string }[] }).created.filter(entry => entry.provider === "claude").map(entry => entry.id)
  expect(created.length).toBeGreaterThan(0)
  const slots = (await list(app)).profiles
  for (const id of created) expect(slots.find(entry => entry.id === id)).toMatchObject({ credentialSource: null, loggedIn: false })
  expect(existsSync(join(borrowed, ".credentials.json"))).toBe(false)
})

test("ChatGPT retires a refused injection, prefers a live local seat, and accepts an injection for the dead local seat", async () => {
  process.env.MERIDIAN_CHATGPT_CREDENTIALS = "owned"
  const borrowed = "synthetic-chatgpt-borrowed-bearer"
  const usedSources: string[] = []
  let refreshCalls = 0
  let refuse = false
  const originalFetch = globalThis.fetch
  const exchange = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.hostname === "auth.openai.com") { refreshCalls++; return new Response(null, { status: 500 }) }
    if (url.hostname !== "chatgpt.com" || !url.pathname.endsWith("/codex/responses")) return Response.json({}, { status: 503 })
    const bearer = new Headers(init?.headers).get("authorization")
    usedSources.push(bearer === `Bearer ${borrowed}` ? "injected" : bearer === `Bearer ${chatGptToken}` ? "own" : "unexpected")
    if (refuse) return Response.json({ error: { code: "invalid_token" } }, { status: 401 })
    return new Response('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_fixture","model":"gpt-6-luna","status":"completed","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream" } })
  }, { preconnect: originalFetch.preconnect }))
  const proxy = createProxyServer({ silent: true })
  const { app } = proxy
  const headers = { host: "localhost:3981", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() }
  const push = () => app.fetch(new Request("http://localhost:3981/profiles/injected-tokens", { method: "POST", headers,
    body: JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), claude: [],
      chatgpt: [{ name: "chat-seat", accountUserId: seatId, accountId: account.accountId, email: account.email, accessToken: borrowed, expiresAt }] }),
  }), loopback)
  const sendTurn = async () => {
    const res = await app.fetch(new Request("http://localhost/v1/responses", { method: "POST", headers,
      body: JSON.stringify({ model: "gpt-6-luna", stream: false, input: "synthetic" }) }))
    await res.text()
    return res.status
  }
  const ready = async () => {
    const res = await app.fetch(new Request("http://localhost/health"))
    return (await res.json() as { chatgpt: { ready: number } }).chatgpt.ready
  }
  try {
    await proxy.chatGpt?.acquire()
    expect((await push()).status).toBe(200)
    expect(await ready()).toBe(1)
    expect(await sendTurn()).toBe(200)
    refuse = true
    expect(await sendTurn()).not.toBe(200)
    expect(await ready()).toBe(0)
    const replacementProcess = makeApp()
    const restartedHealth = await replacementProcess.fetch(new Request("http://localhost/health"))
    expect(await restartedHealth.json()).toMatchObject({ chatgpt: { ready: 0 } })
    await sendTurn()
    expect(usedSources).toEqual(["injected", "injected"])
    refuse = false
    expect((await push()).status).toBe(200)
    expect(await sendTurn()).toBe(200)
    plantChatGpt()
    expect(await sendTurn()).toBe(200)
    expect(usedSources).toEqual(["injected", "injected", "injected", "own"])
    refuse = true
    expect(await sendTurn()).not.toBe(200)
    expect(await ready()).toBe(0)
    const at = Date.now() - 3_600_000
    writeFileSync(join(root, "chatgpt-accounts.json"), JSON.stringify({ version: 1, accounts: [
      { ...account, exchangeStartedAt: at, expiresAt: at },
    ] }))
    const replacement = await push()
    expect(await replacement.json()).toEqual({ accepted: { claude: [], chatgpt: ["chat-seat"] }, ignored: [] })
    expect(await ready()).toBe(1)
    const entries = (await list(app)).profiles.filter(row => row.id === "chat-seat")
    expect(entries).toEqual([expect.objectContaining({ credentialSource: "injected", loginState: "needs_login" })])
    refuse = false
    expect(await sendTurn()).toBe(200)
    expect(usedSources).toEqual(["injected", "injected", "injected", "own", "own", "injected"])
    expect(refreshCalls).toBe(0)
  } finally {
    await proxy.closeBackend?.()
    proxy.chatGpt?.release()
    exchange.mockRestore()
  }
})

test("a read-only instance serves a pushed token for its own seat once that seat's token has run out", async () => {
  process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
  const store = (ends: number) => writeFileSync(join(root, "chatgpt-accounts.json"), JSON.stringify({ version: 1, accounts: [{ ...account, expiresAt: ends }] }))
  store(Date.now() - 3_600_000)
  const bearers: (string | null)[] = []
  const originalFetch = globalThis.fetch
  const upstream = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.hostname !== "chatgpt.com" || !url.pathname.endsWith("/codex/responses")) return Response.json({}, { status: 503 })
    bearers.push(new Headers(init?.headers).get("authorization"))
    return new Response('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_fixture","model":"gpt-6-luna","status":"completed","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream" } })
  }, { preconnect: originalFetch.preconnect }))
  const proxy = createProxyServer({ silent: true })
  const headers = { host: "localhost:3981", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() }
  const push = async () => (await proxy.app.fetch(new Request("http://localhost:3981/profiles/injected-tokens", { method: "POST", headers,
    body: JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), claude: [],
      chatgpt: [{ name: "chat-seat", accountUserId: seatId, accountId: account.accountId, email: account.email, accessToken: "pushed", expiresAt }] }),
  }), loopback)).json()
  const sendTurn = async () => {
    const res = await proxy.app.fetch(new Request("http://localhost/v1/responses", { method: "POST", headers,
      body: JSON.stringify({ model: "gpt-6-luna", stream: false, input: "synthetic" }) }))
    await res.text()
    return res.status
  }
  try {
    expect(await push()).toEqual({ accepted: { claude: [], chatgpt: ["chat-seat"] }, ignored: [] })
    expect(await sendTurn()).toBe(200)
    store(expiresAt)
    expect(await sendTurn()).toBe(200)
    expect(bearers).toEqual(["Bearer pushed", `Bearer ${chatGptToken}`])
    expect(await push()).toEqual({ accepted: { claude: [], chatgpt: [] }, ignored: [{ name: "chat-seat", reason: "own_credential" }] })
  } finally {
    await proxy.closeBackend?.()
    proxy.chatGpt?.release()
    upstream.mockRestore()
  }
})

test("the first ChatGPT push enables dispatch metadata without an owned store or instance restart", async () => {
  delete process.env.MERIDIAN_CHATGPT_CREDENTIALS
  const app = makeApp()
  const health = () => app.fetch(new Request("http://localhost/health"))
  const before = await (await health()).json()
  expect(Object.hasOwn(before as object, "chatgpt")).toBe(false)
  const res = await app.fetch(new Request("http://localhost:3899/profiles/injected-tokens", {
    method: "POST", headers: { host: "localhost:3899", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() }, body: JSON.stringify({
      version: 1, generatedAt: new Date().toISOString(), claude: [],
      chatgpt: [{ name: "later", accountUserId: "user-later", accountId: "workspace", email: null, accessToken: "synthetic-later", expiresAt }],
    }),
  }), loopback)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ accepted: { claude: [], chatgpt: ["later"] }, ignored: [] })
  expect(await (await health()).json()).toMatchObject({ chatgpt: { accounts: 1, ready: 1 } })
  expect(existsSync(join(root, "chatgpt-accounts.json"))).toBe(false)
})
