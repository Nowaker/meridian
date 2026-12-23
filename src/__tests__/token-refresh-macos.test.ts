import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import * as keychain from "../proxy/macosCredentialCommand"
import type { MacosCredentialFailure } from "../proxy/macosCredentialCommand"
import {
  configDirToKeychainService,
  createPlatformCredentialStore,
  ensureFreshToken,
  getStoredPlanFields,
  onMacosCredentialAccessFailure,
  readStoredCredentialSnapshot,
  refreshOAuthToken,
  resetInflightRefresh,
  setCredentialStorePlatformForTests,
  type CredentialsFile,
  type MacosCredentialAccessFailure,
} from "../proxy/tokenRefresh"

const originalFetch = globalThis.fetch
const originalReadonly = process.env.MERIDIAN_CREDENTIALS_READONLY

function credentials(accessToken: string): CredentialsFile {
  return { claudeAiOauth: { accessToken, refreshToken: "synthetic-refresh", expiresAt: 1_800_000_000_000 } }
}

function fixture() {
  const configDir = `/synthetic/${crypto.randomUUID()}`
  const service = configDirToKeychainService(configDir)
  const bytes = new Map<string, Buffer>()
  let readFailure: MacosCredentialFailure = "not-found"
  let writeFailure: MacosCredentialFailure | undefined
  const read = spyOn(keychain, "readMacosCredential").mockImplementation(async (item) => {
    const value = bytes.get(item.service)
    return value ? { ok: true, value } : { ok: false, kind: readFailure }
  })
  const write = spyOn(keychain, "writeMacosCredential").mockImplementation(async (item, value) => {
    if (writeFailure) return { ok: false, kind: writeFailure }
    if (!keychain.macosCredentialValueFits(item, value)) return { ok: false, kind: "value-too-large" }
    bytes.set(item.service, Buffer.from(value))
    return { ok: true }
  })
  const store = () => createPlatformCredentialStore({ claudeConfigDir: configDir })
  return {
    store,
    key: `keychain:${service}`,
    read,
    write,
    put(value: CredentialsFile, encoding: "json" | "hex" = "json") {
      const json = Buffer.from(JSON.stringify(value))
      bytes.set(service, encoding === "hex" ? Buffer.from(json.toString("hex")) : json)
    },
    failRead(kind: MacosCredentialFailure) { bytes.delete(service); readFailure = kind },
    failWrite(kind?: MacosCredentialFailure) { writeFailure = kind },
    stored: () => bytes.get(service)?.toString(),
  }
}

beforeEach(() => {
  setCredentialStorePlatformForTests("darwin")
  delete process.env.MERIDIAN_CREDENTIALS_READONLY
  globalThis.fetch = Object.assign(async () => { throw new Error("Unexpected synthetic test fetch") }, {
    preconnect: originalFetch.preconnect,
  })
})

afterEach(() => {
  resetInflightRefresh()
  spyOn(keychain, "readMacosCredential").mockRestore()
  spyOn(keychain, "writeMacosCredential").mockRestore()
  setCredentialStorePlatformForTests(null)
  globalThis.fetch = originalFetch
  if (originalReadonly === undefined) delete process.env.MERIDIAN_CREDENTIALS_READONLY
  else process.env.MERIDIAN_CREDENTIALS_READONLY = originalReadonly
})

test("ordinary reads share one service snapshot without sharing mutable credentials", async () => {
  const f = fixture()
  f.put(credentials("original"))
  const first = await f.store().read()
  if (!first) throw new Error("Fixture must load")
  first.claudeAiOauth.accessToken = "not-persisted"
  f.put(credentials("external"))

  expect(await f.store().read()).toEqual(credentials("original"))
  expect(await f.store().readAuthoritative?.()).toEqual(credentials("external"))
})

test("authoritative reads honor the backoff from an incompatible Keychain item", async () => {
  const f = fixture()
  f.failRead("incompatible-owner")
  expect(await f.store().read()).toBeNull()
  f.put(credentials("later"))

  expect(await f.store().readAuthoritative?.()).toBeNull()
  expect(f.read).toHaveBeenCalledTimes(1)
})

test("a failed write cannot replace the detached cached credential", async () => {
  const f = fixture()
  f.put(credentials("original"))
  const update = await f.store().read()
  if (!update) throw new Error("Fixture must load")
  update.claudeAiOauth.accessToken = "not-persisted"
  f.failWrite("command-failed")

  expect(await f.store().write(update)).toBe(false)
  expect(await f.store().read()).toEqual(credentials("original"))
})

test("a persisted write keeps its item's hex format and replaces the shared cached value", async () => {
  const f = fixture()
  f.put(credentials("original"), "hex")
  const update = await f.store().read()
  if (!update) throw new Error("Fixture must load")
  update.claudeAiOauth.accessToken = "replacement"

  expect(await f.store().write(update)).toBe(true)
  expect(f.stored()).toBe(Buffer.from(JSON.stringify(credentials("replacement"))).toString("hex"))
  expect(await f.store().read()).toEqual(credentials("replacement"))
  expect(f.read).toHaveBeenCalledTimes(1)
})

test("an explicit sign-in can write a new item even during read backoff", async () => {
  const f = fixture()
  expect(await f.store().read()).toBeNull()

  expect(await f.store().write(credentials("signed-in"))).toBe(true)
  expect(f.stored()).toBe(JSON.stringify(credentials("signed-in")))
  expect(await f.store().read()).toEqual(credentials("signed-in"))
})

test("account facts reflect recovery at the Keychain retry boundary", async () => {
  const f = fixture()
  const clock = spyOn(performance, "now").mockReturnValue(0)
  try {
    expect(await getStoredPlanFields(f.store())).toEqual({})
    const login = credentials("external-login")
    login.claudeAiOauth.rateLimitTier = "recovered-tier"
    f.put(login)
    clock.mockReturnValue(5 * 60_000)

    expect(await getStoredPlanFields(f.store())).toEqual({ rateLimitTier: "recovered-tier" })
  } finally {
    clock.mockRestore()
  }
})

test.each(["incompatible-owner", "precheck-failed"] as const)("%s write blocks maintenance but permits an explicit login to a now absent item", async (failure) => {
  const f = fixture()
  const login = credentials("original")
  login.claudeAiOauth.expiresAt = 1
  f.put(login)
  const store = f.store()
  expect(await store.read()).toEqual(login)
  f.failWrite(failure)
  expect(await store.write(login)).toBe(false)
  const fetchSpy = spyOn(globalThis, "fetch")

  expect(await ensureFreshToken(store)).toBe(false)
  expect(f.read).toHaveBeenCalledTimes(1)
  expect(fetchSpy).not.toHaveBeenCalled()
  f.failRead("not-found")
  f.failWrite()
  expect(await store.write(credentials("signed-in"))).toBe(true)
  expect(await store.read()).toEqual(credentials("signed-in"))
})

test("refresh never exchanges a cached grant once the managed item becomes incompatible", async () => {
  const f = fixture()
  f.put(credentials("original"))
  expect(await f.store().read()).toEqual(credentials("original"))
  f.failRead("incompatible-owner")
  const fetchSpy = spyOn(globalThis, "fetch")

  expect(await refreshOAuthToken(f.store())).toBe(false)
  expect(fetchSpy).not.toHaveBeenCalled()
  expect(f.write).not.toHaveBeenCalled()
})

test("refresh never exchanges a grant from an item already too large to persist", async () => {
  const f = fixture()
  const login = { ...credentials("original"), otherCredData: "x".repeat(8192) }
  f.put(login, "hex")
  expect(await f.store().read()).toEqual(login)
  const fetchSpy = spyOn(globalThis, "fetch")

  expect(await refreshOAuthToken(f.store())).toBe(false)
  expect(fetchSpy).not.toHaveBeenCalled()
  expect(f.write).not.toHaveBeenCalled()
})

test.each([
  { scenario: "enrichment exceeds the line cap", planTier: "tier-" + "p".repeat(800), failure: undefined, savedTier: "old-tier" },
  { scenario: "enrichment fits", planTier: "new-tier", failure: undefined, savedTier: "new-tier" },
  { scenario: "the write command fails", planTier: "new-tier", failure: "command-failed", savedTier: "old-tier" },
] as const)("refresh persists the right bytes when $scenario", async ({ planTier, failure, savedTier }) => {
  const f = fixture()
  const login = credentials("original")
  Object.assign(login.claudeAiOauth, { subscriptionType: "max", rateLimitTier: "old-tier", planCheckedAt: 1 })
  f.put(login, "hex")
  if (failure) f.failWrite(failure)
  const refreshToken = "rotated-" + "r".repeat(1_600)
  const expiresAt = 1_900_000_000_000
  let grants = 0
  let planReads = 0
  globalThis.fetch = Object.assign(async (url: Parameters<typeof fetch>[0]) => {
    switch (String(url)) {
      case "https://platform.claude.com/v1/oauth/token":
        grants++
        return Response.json({ access_token: "rotated-access", refresh_token: refreshToken, expires_at: expiresAt })
      case "https://api.anthropic.com/api/oauth/profile":
        planReads++
        return Response.json({ organization: { organization_type: "claude_max", rate_limit_tier: planTier } })
      default:
        throw new Error("Unexpected synthetic test fetch")
    }
  }, { preconnect: originalFetch.preconnect })
  const failures: MacosCredentialAccessFailure[] = []
  const stop = onMacosCredentialAccessFailure(event => failures.push(event))

  try {
    const refreshed = await refreshOAuthToken(f.store())

    expect(grants).toBe(1)
    expect(planReads).toBe(1)
    expect(f.write).toHaveBeenCalledTimes(1)
    expect(refreshed).toBe(true)
    // A renewal the item could not take is what readers get; the item keeps its login.
    expect((await f.store().readAuthoritative?.())?.claudeAiOauth).toMatchObject({ accessToken: "rotated-access", refreshToken, expiresAt })
    const persisted: CredentialsFile = JSON.parse(Buffer.from(f.stored() ?? "", "hex").toString())
    expect(persisted.claudeAiOauth).toMatchObject(failure ? login.claudeAiOauth : {
      accessToken: "rotated-access", refreshToken, expiresAt, rateLimitTier: savedTier,
    })
    if (savedTier === "old-tier") expect(persisted.claudeAiOauth.planCheckedAt).toBe(1)
    expect(failures).toEqual(failure ? [{ key: f.key, operation: "write", reason: failure }] : [])
  } finally {
    stop()
  }
})

test("incompatible Keychain access reports a classified failure without proving logout", async () => {
  const f = fixture()
  f.failRead("incompatible-owner")
  const failures: MacosCredentialAccessFailure[] = []
  const stop = onMacosCredentialAccessFailure(failure => failures.push(failure))
  try {
    const store = f.store()
    expect(await readStoredCredentialSnapshot(store)).toEqual({ presence: "unknown" })
    expect(failures).toEqual([{ key: f.key, operation: "read", reason: "incompatible-owner" }])
  } finally {
    stop()
  }
})

test("missing items stay quiet and recurring write failures have a bounded diagnostic rate", async () => {
  const f = fixture()
  f.failWrite("command-failed")
  let now = 1_000
  const clock = spyOn(performance, "now").mockImplementation(() => now)
  const failures: MacosCredentialAccessFailure[] = []
  const stop = onMacosCredentialAccessFailure(failure => failures.push(failure))
  try {
    const store = f.store()
    expect(await store.read()).toBeNull()
    expect(failures).toEqual([])

    for (let i = 0; i < 3; i++) expect(await store.write(credentials("fixture"))).toBe(false)
    const warning: MacosCredentialAccessFailure = { key: f.key, operation: "write", reason: "command-failed" }
    expect(failures).toEqual([warning])

    now += 5 * 60_000
    expect(await store.write(credentials("fixture"))).toBe(false)
    expect(failures).toEqual([warning, warning])
  } finally {
    stop()
    clock.mockRestore()
  }
})
