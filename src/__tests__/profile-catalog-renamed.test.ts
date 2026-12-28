/** An account the catalog's source has renamed stays one profile here, through the whole import route. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as custody from "../proxy/claudeRenewalCustody"
import * as organizations from "../proxy/organizationName"
import { enableDiskProfileDiscovery, getActiveProfileId, resetActiveProfile, resetDiskProfileDiscovery, setActiveProfile, type ProfileConfig } from "../proxy/profiles"
import { createProxyServer } from "../proxy/server"
import * as tokens from "../proxy/tokenRefresh"
import { ensureTokenRouteSecret, TOKEN_ROUTE_SECRET_HEADER } from "../proxy/tokenRouteSecret"
import { loadSettings, saveSettings } from "../settings"
import { createOwnedCredentialStore, installModelsMock } from "./modelsMock"
import { installSdkMock } from "./sdkMock"

installSdkMock(() => ({ query: () => { throw new Error("Catalog must not call a model") } }))
installModelsMock(() => ({ getClaudeAuthStatusAsync: async () => ({ loggedIn: false }) }))

const expiresAt = Date.UTC(2035, 0, 1)
const incoming = { id: "team-20x", type: "claude-max", aliases: ["first-name", "team-5x"], accountUuid: "account-1", organizationUuid: "org-1" }
const sameAccount = { name: "Org", email: null, accountUuid: "account-1", organizationUuid: "org-1" }
const loopback = { incoming: { socket: { remoteAddress: "127.0.0.1" } } }
const envKeys = ["MERIDIAN_CONFIG_DIR", "MERIDIAN_CHATGPT_CREDENTIALS", "MERIDIAN_CHATGPT_STORE_PATH", "MERIDIAN_CREDENTIALS_READONLY", "MERIDIAN_API_KEY"] as const
let savedEnv: Map<string, string | undefined>
let root: string
let restore: () => void

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "meridian-catalog-renamed-"))
  savedEnv = new Map(envKeys.map(key => [key, process.env[key]]))
  for (const key of envKeys) delete process.env[key]
  Object.assign(process.env, { MERIDIAN_CONFIG_DIR: root, MERIDIAN_CHATGPT_STORE_PATH: join(root, "chatgpt-accounts.json"), MERIDIAN_CHATGPT_CREDENTIALS: "owned" })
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

const dirOf = (name: string) => join(root, "profiles", name)
const onDisk = (): ProfileConfig[] => JSON.parse(readFileSync(join(root, "profiles.json"), "utf8"))
const claude = (id: string) => ({ provider: "claude", id })

/** Profiles as a pushed-access machine has them: a folder, and no login. */
function plant(...profiles: ProfileConfig[]) {
  for (const profile of profiles) {
    if (!profile.claudeConfigDir) continue
    mkdirSync(join(profile.claudeConfigDir, "backups"), { recursive: true })
    writeFileSync(join(profile.claudeConfigDir, ".claude.json"), "{}")
  }
  writeFileSync(join(root, "profiles.json"), JSON.stringify(profiles))
}

function plantHistory(dir: string) {
  mkdirSync(join(dir, "projects", "work"), { recursive: true })
  writeFileSync(join(dir, "projects", "work", "session.jsonl"), "{}\n")
}

function plantLogin(dir: string, accessToken = "synthetic-own-access", expires = expiresAt, refreshToken = accessToken && "synthetic-own-refresh") {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken, refreshToken, expiresAt: expires } }))
}

const makeApp = (profiles?: ProfileConfig[]) => createProxyServer({ silent: true, ...(profiles ? { profiles } : {}) }).app
type App = ReturnType<typeof makeApp>
type Report = Record<"created" | "updated" | "unchanged" | "localOnly", { id: string }[]> & { refused: { id: string; reason: string }[] }

async function importCatalog(app: App, ...entries: object[]): Promise<Report> {
  const response = await app.fetch(new Request("http://127.0.0.1:3899/profiles/catalog/import", {
    method: "POST", headers: { host: "127.0.0.1:3899", "content-type": "application/json" },
    body: JSON.stringify({ version: 1, generatedAt: "2026-12-27T08:00:00Z", hostname: "fixture", claude: entries, chatgpt: [] }),
  }), loopback)
  expect(response.status).toBe(200)
  return await response.json() as Report
}

const push = (app: App, ...ids: string[]) => app.fetch(new Request("http://127.0.0.1:3899/profiles/injected-tokens", {
  method: "POST", headers: { host: "127.0.0.1:3899", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() },
  body: JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), source: "fixture", chatgpt: [],
    claude: ids.map(id => ({ id, accessToken: `synthetic-pushed-${id}`, expiresAt })) }),
}), loopback)

async function list(app: App): Promise<Record<string, unknown>[]> {
  const response = await app.fetch(new Request("http://localhost/profiles/list"))
  return (await response.json() as { profiles: Record<string, unknown>[] }).profiles
}

describe("only the old name is here", () => {
  test("the profile takes the new name, with its folder, its history and everything that names it", async () => {
    plant({ id: "other", claudeConfigDir: dirOf("other") }, { id: "team-5x", claudeConfigDir: dirOf("team-5x"), aliases: ["first-name"] })
    plantHistory(dirOf("team-5x"))
    const app = makeApp()
    await importCatalog(app, { ...incoming, id: "team-5x", aliases: ["first-name"] })
    saveSettings({ profileOrder: ["team-5x", "other"], cvpProfileOrder: ["other", "team-5x"], cvpActiveProfile: "team-5x" })
    setActiveProfile("team-5x")

    expect(await importCatalog(app, incoming)).toEqual({ created: [], updated: [claude("team-20x")], unchanged: [], localOnly: [claude("other")], refused: [] })

    expect(onDisk()).toEqual([
      { id: "other", claudeConfigDir: dirOf("other") },
      { id: "team-20x", claudeConfigDir: dirOf("team-20x"), aliases: ["first-name", "team-5x"] },
    ])
    expect(existsSync(join(dirOf("team-20x"), "projects", "work", "session.jsonl"))).toBe(true)
    expect(existsSync(dirOf("team-5x"))).toBe(false)
    expect(loadSettings()).toMatchObject({ activeProfile: "team-20x", profileOrder: ["team-20x", "other"], cvpProfileOrder: ["other", "team-20x"], cvpActiveProfile: "team-20x" })
    expect(getActiveProfileId()).toBe("team-20x")
    expect(JSON.parse(readFileSync(join(root, "profile-catalog.json"), "utf8")).claude.map((entry: { id: string }) => entry.id)).toEqual(["team-20x"])
    expect(await (await push(app, "team-20x")).json()).toMatchObject({ accepted: { claude: ["team-20x"] } })
  })

  test("an old name the source still uses for another profile is no rename", async () => {
    plant({ id: "team-5x", claudeConfigDir: dirOf("team-5x") })
    const report = await importCatalog(makeApp(), incoming, { id: "team-5x", type: "claude-max" })
    expect(report).toMatchObject({ created: [claude("team-20x")], refused: [] })
    expect(onDisk().map(profile => profile.id)).toEqual(["team-5x", "team-20x"])
  })
})

describe("both names are here", () => {
  /** The old entry's folder is not named after it, as a browser sign-in leaves it. */
  const old: () => ProfileConfig = () => ({ id: "team-5x", claudeConfigDir: dirOf(".add-fixture"), aliases: ["first-name"] })
  const slot: () => ProfileConfig = () => ({ id: "team-20x", claudeConfigDir: dirOf("team-20x") })

  test("a read-only machine joins them, serves on the token it has, and a second import changes nothing", async () => {
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    plant(old(), { id: "other", claudeConfigDir: dirOf("other") }, slot())
    plantHistory(dirOf(".add-fixture"))
    plantLogin(dirOf(".add-fixture"), "", 0)
    organizations.rememberOrganization("team-5x", sameAccount)
    saveSettings({ profileOrder: ["team-20x", "other", "team-5x"], activeProfile: "team-5x", routingManagedExcludedProfiles: ["team-5x", "other"], routingExcludedProfiles: [] })
    const app = makeApp()
    expect(await (await push(app, "team-20x")).json()).toMatchObject({ accepted: { claude: ["team-20x"] } })
    const served = join(root, "injected-claude", createHash("sha256").update("team-20x").digest("hex"))
    plantHistory(served)
    setActiveProfile("team-5x")
    const pushed = readFileSync(join(root, "injected-tokens.json"), "utf8")

    const report = await importCatalog(app, incoming)
    expect(report).toEqual({ created: [], updated: [claude("team-20x")], unchanged: [], localOnly: [claude("other")], refused: [] })

    expect(onDisk()).toEqual([
      { id: "team-20x", claudeConfigDir: dirOf(".add-fixture"), aliases: ["first-name", "team-5x"] },
      { id: "other", claudeConfigDir: dirOf("other") },
    ])
    expect(existsSync(join(dirOf(".add-fixture"), "projects", "work", "session.jsonl"))).toBe(true)
    expect(existsSync(dirOf("team-20x"))).toBe(false)
    expect(existsSync(join(served, "projects", "work", "session.jsonl"))).toBe(true)
    expect(readFileSync(join(root, "injected-tokens.json"), "utf8")).toBe(pushed)
    expect(await list(app)).toMatchObject([{ id: "team-20x", credentialSource: "injected" }, { id: "other" }])
    expect(getActiveProfileId()).toBe("team-20x")
    // The supervisor wrote its list about two profiles; what it said of the old name is not about this one.
    expect(loadSettings()).toMatchObject({ activeProfile: "team-20x", profileOrder: ["team-20x", "other"], routingManagedExcludedProfiles: ["other"] })

    const profiles = readFileSync(join(root, "profiles.json"), "utf8")
    const settings = readFileSync(join(root, "settings.json"), "utf8")
    expect(await importCatalog(app, incoming)).toEqual({ created: [], updated: [], unchanged: [claude("team-20x")], localOnly: [claude("other")], refused: [] })
    expect(readFileSync(join(root, "profiles.json"), "utf8")).toBe(profiles)
    expect(readFileSync(join(root, "settings.json"), "utf8")).toBe(settings)
  })

  test("the new name keeps its folder when that one holds the history", async () => {
    plant(old(), slot())
    plantHistory(dirOf("team-20x"))
    expect(await importCatalog(makeApp(), incoming)).toMatchObject({ updated: [claude("team-20x")], localOnly: [], refused: [] })
    expect(onDisk()).toEqual([{ ...slot(), aliases: ["first-name", "team-5x"] }])
    expect(existsSync(join(dirOf("team-20x"), "projects", "work", "session.jsonl"))).toBe(true)
  })

  test("two folders with a history stay two profiles", async () => {
    plant(old(), slot())
    plantHistory(dirOf(".add-fixture"))
    plantHistory(dirOf("team-20x"))
    const before = onDisk()
    const { refused } = await importCatalog(makeApp(), incoming)
    expect(refused).toMatchObject([{ id: "team-5x", reason: expect.stringContaining("history") }])
    expect(onDisk()).toEqual(before)
  })

  test("a login under either name keeps both", async () => {
    plant(old(), slot())
    const before = onDisk()
    for (const dir of [dirOf(".add-fixture"), dirOf("team-20x")]) {
      plantLogin(dir)
      const { refused } = await importCatalog(makeApp(), incoming)
      expect(refused).toMatchObject([{ id: "team-5x", reason: expect.stringContaining("login") }])
      expect(onDisk()).toEqual(before)
      rmSync(join(dir, ".credentials.json"))
    }
  })
})

describe("a login without an access token is left under the old name", () => {
  const leftover = (dir: string) => plantLogin(dir, "", 0, "synthetic-leftover-refresh")
  const plantPair = () => {
    plant({ id: "team-5x", claudeConfigDir: dirOf(".add-fixture"), aliases: ["first-name"] }, { id: "team-20x", claudeConfigDir: dirOf("team-20x") })
    leftover(dirOf(".add-fixture"))
    organizations.rememberOrganization("team-5x", sameAccount)
  }
  const expectBoth = async (app = makeApp()) => {
    const before = onDisk()
    expect((await importCatalog(app, incoming)).refused).toMatchObject([{ id: "team-5x", reason: expect.stringContaining("login") }])
    expect(onDisk()).toEqual(before)
  }

  test("a machine that never renews joins them, keeps what is stored, and serves on pushed access", async () => {
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    plantPair()
    const file = join(dirOf(".add-fixture"), ".credentials.json")
    const stored = readFileSync(file, "utf8")
    const app = makeApp()
    await push(app, "team-20x")
    expect(await importCatalog(app, incoming)).toMatchObject({ updated: [claude("team-20x")], refused: [] })
    expect(onDisk()).toEqual([{ id: "team-20x", claudeConfigDir: dirOf(".add-fixture"), aliases: ["first-name", "team-5x"] }])
    expect(readFileSync(file, "utf8")).toBe(stored)
    expect(await (await push(app, "team-20x")).json()).toMatchObject({ accepted: { claude: ["team-20x"] } })
    expect(await list(app)).toMatchObject([{ id: "team-20x", credentialSource: "injected" }])
  })

  test("a machine that renews its own logins leaves both", async () => {
    plantPair()
    await expectBoth()
  })

  test("so does one that never renews, when the account is not known to be the same", async () => {
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    plantPair()
    organizations.rememberOrganization("team-5x", { ...sameAccount, organizationUuid: null })
    const app = makeApp()
    await push(app, "team-20x")
    await expectBoth(app)
  })

  test("so does one where the join would delete what is stored", async () => {
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    plantPair()
    plantHistory(dirOf("team-20x"))
    const app = makeApp()
    await push(app, "team-20x")
    await expectBoth(app)
    expect(existsSync(join(dirOf(".add-fixture"), ".credentials.json"))).toBe(true)
  })

  test("so does one where the leftover is under the new name", async () => {
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    plantPair()
    rmSync(join(dirOf(".add-fixture"), ".credentials.json"))
    leftover(dirOf("team-20x"))
    const app = makeApp()
    await push(app, "team-20x")
    await expectBoth(app)
  })
})

describe("the old profile stays as it is", () => {
  const plantOld = () => plant({ id: "team-5x", claudeConfigDir: dirOf("team-5x") })
  const expectKept = async (reason: string, app = makeApp(), entries: object[] = [incoming]) => {
    const before = onDisk()
    const report = await importCatalog(app, ...entries)
    expect(report.refused).toEqual(expect.arrayContaining([{ ...claude("team-5x"), reason: expect.stringContaining(reason) }]))
    expect(onDisk()).toEqual(expect.arrayContaining(before))
    return report
  }

  test("with a login of its own, even an expired one, and no second slot appears for the account", async () => {
    plantOld()
    plantLogin(dirOf("team-5x"), "synthetic-own-access", 1)
    expect((await expectKept("login")).created).toEqual([])
    expect(onDisk()).toHaveLength(1)
  })

  test("with a login that cannot be read", async () => {
    plantOld()
    writeFileSync(join(dirOf("team-5x"), ".credentials.json"), "{")
    await expectKept("could not be read")
    expect(onDisk()).toHaveLength(1)
  })

  test("while its login is being renewed", async () => {
    plantOld()
    const renewing = spyOn(custody, "renewalInProgress").mockReturnValue({ ok: false, code: "renewal_in_progress", error: "renewing", hint: "later" })
    try { await expectKept("being renewed") } finally { renewing.mockRestore() }
    expect(onDisk()).toHaveLength(1)
  })

  test("when the startup configuration defines it", async () => {
    writeFileSync(join(root, "profiles.json"), "[]")
    const report = await importCatalog(makeApp([{ id: "team-5x", claudeConfigDir: dirOf("team-5x") }]), incoming)
    expect(report).toMatchObject({ created: [], refused: [{ id: "team-5x", reason: expect.stringContaining("profiles.json") }] })
    expect(onDisk()).toEqual([])
  })

  test.each(["accountUuid", "organizationUuid"])("when its known %s is another, and the new account still gets its slot", async key => {
    plantOld()
    organizations.rememberOrganization("team-5x", { ...sameAccount, [key]: "different" })
    expect((await expectKept("another account")).created).toMatchObject([claude("team-20x")])
  })

  test("when two entries claim its name, and both still get their slots", async () => {
    plantOld()
    const report = await expectKept("more than one", makeApp(), [incoming, { id: "rival", type: "claude-max", aliases: ["team-5x"] }])
    expect(report.created).toMatchObject([claude("team-20x"), claude("rival")])
  })
})
