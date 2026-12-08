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
const keyList = ["MERIDIAN_CONFIG_DIR", "MERIDIAN_CHATGPT_CREDENTIALS", "MERIDIAN_CHATGPT_STORE_PATH", "MERIDIAN_CREDENTIALS_READONLY", "MERIDIAN_API_KEY"] as const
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

function plantChatGpt() {
  writeFileSync(join(root, "chatgpt-accounts.json"), JSON.stringify({ version: 1, accounts: [account] }))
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
