/**
 * A renewed Claude login that could not be saved. The token endpoint retires
 * the refresh token it was sent, so the reply is the only copy of the login
 * until it reaches the credential store. On 2026-12-23 mini lost four logins
 * to a Keychain that failed for a moment right after a renewal.
 *
 * Fake endpoint, fake Keychain commands and throwaway directories only.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { settleAuthLifecycleWrites } from "../proxy/authLifecycle"
import { noteClaudeTokenRejected, onClaudeRenewalNotice, settleClaudeRenewals, type ClaudeRenewalNotice } from "../proxy/claudeRenewalCustody"
import * as fs from "node:fs"
import * as keychain from "../proxy/macosCredentialCommand"
import { fetchOAuthUsageResult } from "../proxy/oauthUsage"
import { deadClaudeLogin, liveOwnClaudeCredential } from "../proxy/profileLoginState"
import { createFileDesignTokenStore, getDesignAccessToken } from "../proxy/design"
import { applyProfileRemove } from "../proxy/profileRemove"
import { applyProfileRename } from "../proxy/profileRename"
import { createProxyServer, startProxyServer } from "../proxy/server"
import { diagnosticLog } from "../telemetry"
import {
  configDirToCredentialsFile,
  configDirToKeychainService,
  createPlatformCredentialStore,
  ensureFreshToken,
  readStoredCredentialSnapshot,
  refreshOAuthToken,
  resetInflightRefresh,
  setCredentialStorePlatformForTests,
  type CredentialsFile,
} from "../proxy/tokenRefresh"

const TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile"
const HOUR = 3_600_000
const RETRY_DELAYS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]
const PLAN_WAIT = 2_500
const environment = ["MERIDIAN_CONFIG_DIR", "MERIDIAN_CREDENTIALS_READONLY", "MERIDIAN_SESSION_DIR", "MERIDIAN_NO_UPDATE_CHECK", "MERIDIAN_CLAUDE_PATH"] as const
const originalFetch = globalThis.fetch

let root: string
let savedEnv: ReadonlyArray<string | undefined>
let keychainItem: Buffer | undefined
let keychainReads: "ok" | "failing"
let keychainWrites: "ok" | "failing" | "lands-but-reports-failure"
let endpoint: ReturnType<typeof tokenEndpoint>
let timers: ReturnType<typeof manualTimers>
let notices: ClaudeRenewalNotice[]
let stopNotices: () => void

/** Holds back the custody timers, by their delays, until a test runs them; every other timer is real. */
function manualTimers() {
  type Timer = { readonly delay: number; readonly run: () => void; unrefed: boolean }
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout }
  const armed: Timer[] = []
  const waiting: Array<{ readonly delays: readonly number[]; readonly resolve: (timer: Timer) => void }> = []
  const take = (delays: readonly number[]) => {
    const index = armed.findIndex(timer => delays.includes(timer.delay))
    return index < 0 ? undefined : armed.splice(index, 1)[0]
  }
  spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay: number, ...args: unknown[]) => {
    if (delay !== PLAN_WAIT && !RETRY_DELAYS.includes(delay)) return Reflect.apply(real.set, globalThis, [run, delay, ...args])
    const timer: Timer = { delay, run, unrefed: false }
    armed.push(timer)
    const waiter = waiting.findIndex(({ delays }) => delays.includes(delay))
    if (waiter >= 0) waiting.splice(waiter, 1)[0]!.resolve(take([delay])!)
    return Object.assign(timer, { unref: () => { timer.unrefed = true; return timer } })
  }) as unknown as typeof setTimeout)
  spyOn(globalThis, "clearTimeout").mockImplementation(((timer: unknown) => {
    const index = armed.indexOf(timer as Timer)
    if (index >= 0) armed.splice(index, 1)
    else real.clear(timer as Parameters<typeof clearTimeout>[0])
  }) as typeof clearTimeout)
  return {
    armed: () => armed.map(timer => timer.delay),
    /** The next timer with one of these delays, as soon as it is armed. */
    next: (...delays: number[]) => {
      const timer = take(delays)
      return timer ? Promise.resolve(timer) : new Promise<Timer>(resolve => { waiting.push({ delays, resolve }) })
    },
    restore() {
      spyOn(globalThis, "setTimeout").mockRestore()
      spyOn(globalThis, "clearTimeout").mockRestore()
    },
  }
}

/** Runs the armed background retry and resolves with what it reported. */
async function retry(armed = timers.next(...RETRY_DELAYS)): Promise<ClaudeRenewalNotice> {
  const reported = new Promise<ClaudeRenewalNotice>(resolve => {
    const stop = onClaudeRenewalNotice(notice => { stop(); resolve(notice) })
  })
  const timer = await armed
  timer.run()
  return reported
}

/** Rotates like Anthropic: each exchange retires the refresh token it was sent. */
function tokenEndpoint() {
  const sent: string[] = []
  const state = { valid: "refresh-0", issued: 0, lifetimeMs: 8 * HOUR, sent }
  globalThis.fetch = Object.assign(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(url) !== TOKEN_URL) throw new Error(`Unexpected synthetic fetch: ${String(url)}`)
    const { refresh_token: token } = JSON.parse(String(init?.body)) as { refresh_token: string }
    sent.push(token)
    if (token !== state.valid) return Response.json({ error: "invalid_grant" }, { status: 400 })
    state.issued++
    state.valid = `refresh-${state.issued}`
    return Response.json({ access_token: `access-${state.issued}`, refresh_token: state.valid, expires_at: Date.now() + state.lifetimeMs })
  }, { preconnect: originalFetch.preconnect })
  return state
}

function login(n: number | string, expiresAt = Date.now() - 1_000): CredentialsFile {
  return { claudeAiOauth: { accessToken: `access-${n}`, refreshToken: `refresh-${n}`, expiresAt,
    subscriptionType: "max", rateLimitTier: "standard", planCheckedAt: Date.now() }, otherField: "kept" }
}

const profileDir = () => join(root, "profile")
const platformStore = () => createPlatformCredentialStore({ claudeConfigDir: profileDir() })
const setKeychain = (value: CredentialsFile) => { keychainItem = Buffer.from(JSON.stringify(value)) }
/** The renewed login, held because the Keychain refused the write. */
async function holdRenewal(): Promise<void> {
  keychainWrites = "failing"
  expect(await refreshOAuthToken(platformStore())).toBe(true)
  expect(inKeychain()).toMatchObject({ refreshToken: "refresh-0" })
}
const inKeychain = () => (JSON.parse(String(keychainItem)) as CredentialsFile).claudeAiOauth

beforeEach(() => {
  savedEnv = environment.map(key => process.env[key])
  root = mkdtempSync(join(tmpdir(), "meridian-renewal-custody-"))
  mkdirSync(profileDir())
  process.env.MERIDIAN_CONFIG_DIR = join(root, "config")
  process.env.MERIDIAN_SESSION_DIR = join(root, "sessions")
  process.env.MERIDIAN_NO_UPDATE_CHECK = "1"
  delete process.env.MERIDIAN_CREDENTIALS_READONLY
  setCredentialStorePlatformForTests("darwin")
  keychainReads = keychainWrites = "ok"
  setKeychain(login(0))
  const service = configDirToKeychainService(profileDir())
  spyOn(keychain, "readMacosCredential").mockImplementation(async item => {
    if (item.service !== service) throw new Error("Unexpected Keychain item")
    if (keychainReads === "failing") return { ok: false, kind: "precheck-failed" }
    return keychainItem ? { ok: true, value: keychainItem } : { ok: false, kind: "not-found" }
  })
  spyOn(keychain, "writeMacosCredential").mockImplementation(async (item, value) => {
    if (item.service !== service) throw new Error("Unexpected Keychain item")
    if (keychainWrites === "failing") return { ok: false, kind: "precheck-failed" }
    keychainItem = Buffer.from(value)
    return keychainWrites === "ok" ? { ok: true } : { ok: false, kind: "timeout" }
  })
  endpoint = tokenEndpoint()
  timers = manualTimers()
  notices = []
  stopNotices = onClaudeRenewalNotice(notice => notices.push(notice))
})

afterEach(async () => {
  resetInflightRefresh()
  stopNotices()
  timers.restore()
  await settleAuthLifecycleWrites()
  spyOn(keychain, "readMacosCredential").mockRestore()
  spyOn(keychain, "writeMacosCredential").mockRestore()
  setCredentialStorePlatformForTests(null)
  globalThis.fetch = originalFetch
  environment.forEach((key, i) => {
    const value = savedEnv[i]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
  rmSync(root, { recursive: true, force: true })
})

test("a renewal whose write fails once keeps its login, and the next renewal does not send the retired token", async () => {
  keychainWrites = "failing"
  await refreshOAuthToken(platformStore())
  keychainWrites = "ok"
  // Past the five minutes a failed Keychain access is left alone, where mini sent the retired token.
  const later = performance.now() + 6 * 60_000
  const clock = spyOn(performance, "now").mockReturnValue(later)
  try {
    const renewed = await refreshOAuthToken(platformStore())
    expect(endpoint.sent).toEqual(["refresh-0"])
    expect(renewed).toBe(true)
  } finally {
    clock.mockRestore()
  }

  expect(await ensureFreshToken(platformStore())).toBe(true)
  expect(inKeychain()).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1" })
})

test("a file store that refuses a write keeps the stored login intact and the renewed one alive", async () => {
  if (process.getuid?.() === 0) return
  setCredentialStorePlatformForTests("linux")
  const file = configDirToCredentialsFile(profileDir())
  writeFileSync(file, JSON.stringify(login(0)))
  chmodSync(file, 0o444)
  await refreshOAuthToken(platformStore())
  chmodSync(file, 0o644)

  const renewed = await refreshOAuthToken(platformStore())

  expect(endpoint.sent).toEqual(["refresh-0"])
  expect(renewed).toBe(true)
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ claudeAiOauth: { refreshToken: "refresh-1" }, otherField: "kept" })
})

test.each(["unreadable store", "publication lock unavailable"] as const)("a renewal that meets: %s, before its write keeps its login", async obstacle => {
  const store = platformStore()
  const lockDirectory = dirname(store.publicationLockTarget!())
  const exchange = globalThis.fetch
  globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
    const reply = await exchange(...args)
    if (obstacle === "unreadable store") keychainReads = "failing"
    else {
      mkdirSync(dirname(lockDirectory), { recursive: true })
      writeFileSync(lockDirectory, "a file where the locks go")
    }
    return reply
  }, { preconnect: originalFetch.preconnect })
  await refreshOAuthToken(store)
  globalThis.fetch = exchange
  keychainReads = "ok"
  rmSync(lockDirectory, { force: true, recursive: true })

  const clock = spyOn(performance, "now").mockReturnValue(performance.now() + 6 * 60_000)
  const renewed = await refreshOAuthToken(store).finally(() => clock.mockRestore())

  expect(endpoint.sent).toEqual(["refresh-0"])
  expect(renewed).toBe(true)
  expect(inKeychain()).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1" })
  expect(notices.map(notice => notice.state)).toEqual(["held", "saved"])
  expect(notices[0]).toMatchObject({ reason: obstacle === "unreadable store" ? "unverified" : "publication-lock-unavailable" })
})

test("a hanging plan lookup neither hides nor loses the renewal", async () => {
  const stale = login(0)
  stale.claudeAiOauth.planCheckedAt = 0
  setKeychain(stale)
  const exchange = globalThis.fetch
  const lookedUp = Promise.withResolvers<void>()
  globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
    if (String(args[0]) !== PROFILE_URL) return exchange(...args)
    lookedUp.resolve()
    return new Promise<Response>(() => {})
  }, { preconnect: originalFetch.preconnect })

  const renewing = refreshOAuthToken(platformStore())
  await lookedUp.promise
  expect((await platformStore().read())?.claudeAiOauth.accessToken).toBe("access-1")
  const wait = await timers.next(PLAN_WAIT)
  wait.run()

  expect(await renewing).toBe(true)
  expect(inKeychain()).toMatchObject({ refreshToken: "refresh-1", rateLimitTier: "standard" })
})

test("an unsaved renewal is retried from 1 s up to every 30 s until it is saved, without keeping the process alive", async () => {
  await holdRenewal()
  let timer = await timers.next(...RETRY_DELAYS)
  const delays = [timer.delay]
  while (delays.length < 9) {
    timer.run()
    timer = await timers.next(...RETRY_DELAYS)
    delays.push(timer.delay)
    expect(timer.unrefed).toBe(true)
  }
  expect(delays).toEqual([...RETRY_DELAYS, 30_000, 30_000, 30_000])
  const reported = notices.length

  keychainWrites = "ok"
  expect(await retry(Promise.resolve(timer))).toMatchObject({ state: "saved" })

  expect(inKeychain()).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1" })
  expect(timers.armed()).toEqual([])
  expect(endpoint.sent).toEqual(["refresh-0"])
  // One line per change of the retry, not one per retry.
  expect(notices.slice(0, reported).map(notice => "retryInMs" in notice && notice.retryInMs)).toEqual(RETRY_DELAYS)
  expect(JSON.stringify(notices)).not.toMatch(/(?:access|refresh)-\d/)
})

test("readers get the held login while the store has the replaced one or cannot be read, and it is not a logout", async () => {
  await holdRenewal()
  const store = platformStore()
  for (const reads of ["ok", "failing"] as const) {
    keychainReads = reads
    for (const read of [store.read, store.readAuthoritative!, () => store.readAuthoritative!("publication")]) {
      expect(await read()).toMatchObject({ claudeAiOauth: { accessToken: "access-1", refreshToken: "refresh-1" }, otherField: "kept" })
    }
    const stored = await readStoredCredentialSnapshot(store, "authoritative")
    expect(stored.presence).toBe("present")
    expect(await liveOwnClaudeCredential(store)).toBe(true)
    expect(await deadClaudeLogin(store, stored)).toBeNull()
    expect(await ensureFreshToken(store)).toBe(true)
  }
  expect(endpoint.sent).toEqual(["refresh-0"])

  // A browser sign-in compares what it saw before and after; the save in between must not read as a change.
  const seen = await store.readAuthoritative!()
  keychainReads = keychainWrites = "ok"
  expect(await retry()).toMatchObject({ state: "saved" })
  expect(await store.readAuthoritative!("publication")).toEqual(seen)
})

test("a held login that is itself due renews with its own refresh token, and replaces the login still stored", async () => {
  endpoint.lifetimeMs = 60_000
  await holdRenewal()
  endpoint.lifetimeMs = 8 * HOUR

  expect(await ensureFreshToken(platformStore())).toBe(true)
  expect(endpoint.sent).toEqual(["refresh-0", "refresh-1"])
  expect(inKeychain()).toMatchObject({ refreshToken: "refresh-0" })
  keychainWrites = "ok"
  expect(await retry()).toMatchObject({ state: "saved" })

  expect(inKeychain()).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" })
})

test("a 401 renews the held login with its own token only when the held access token drew it", async () => {
  await holdRenewal()
  const usage = (rejected: string) => fetchOAuthUsageResult({ store: platformStore(), force: true, profileId: `held-${rejected}`,
    fetchImpl: async (_url, init) => new Headers(init?.headers).get("authorization") === `Bearer ${rejected}`
      ? new Response(null, { status: 401 }) : Response.json({}) })

  await usage("access-0")
  expect(await refreshOAuthToken(platformStore())).toBe(true)
  expect(endpoint.sent).toEqual(["refresh-0"])

  await usage("access-1")
  expect(endpoint.sent).toEqual(["refresh-0", "refresh-1"])
  expect((await platformStore().read())?.claudeAiOauth.accessToken).toBe("access-2")
  expect(inKeychain()).toMatchObject({ refreshToken: "refresh-0" })
})

test("a file write that fails part way puts the stored login back", async () => {
  setCredentialStorePlatformForTests("linux")
  const file = configDirToCredentialsFile(profileDir())
  const before = JSON.stringify(login(0))
  writeFileSync(file, before)
  const real = fs.writeSync
  const write = spyOn(fs, "writeSync")
  write.mockImplementationOnce(((fd: number, contents: Buffer, offset: number, length: number, position: number) =>
    real(fd, contents, offset, Math.floor(length / 2), position)) as typeof fs.writeSync)
  write.mockImplementationOnce(() => { throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" }) })
  try {
    expect(await platformStore().write(login("longer-than-the-first"))).toBe(false)
    expect(readFileSync(file, "utf8")).toBe(before)

    write.mockImplementationOnce(((fd: number, contents: Buffer, offset: number, length: number, position: number) =>
      real(fd, contents, offset, Math.floor(length / 2), position)) as typeof fs.writeSync)
    expect(await platformStore().write(login(7))).toBe(true)
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ claudeAiOauth: { refreshToken: "refresh-7" } })
  } finally {
    write.mockRestore()
  }
})

test("a second renewal recognises the first one's write that landed unseen", async () => {
  endpoint.lifetimeMs = 60_000
  keychainWrites = "lands-but-reports-failure"
  expect(await refreshOAuthToken(platformStore())).toBe(true)
  keychainReads = "failing"
  expect(await refreshOAuthToken(platformStore())).toBe(true)
  expect(endpoint.sent).toEqual(["refresh-0", "refresh-1"])
  expect(inKeychain()).toMatchObject({ refreshToken: "refresh-1" })

  keychainReads = keychainWrites = "ok"
  expect(await retry()).toMatchObject({ state: "saved" })
  expect(inKeychain()).toMatchObject({ refreshToken: "refresh-2" })
})

test("a write that landed although it reported failure counts as saved and is not repeated", async () => {
  keychainWrites = "lands-but-reports-failure"
  expect(await refreshOAuthToken(platformStore())).toBe(true)

  expect(await retry()).toMatchObject({ state: "saved" })
  expect(keychain.writeMacosCredential).toHaveBeenCalledTimes(1)
  expect(inKeychain()).toMatchObject({ refreshToken: "refresh-1" })
})

test.each([
  { found: "a new sign-in", stored: login("other", Date.now() + HOUR), reason: "grant-changed" },
  { found: "a signed-out credential", stored: { claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0 } }, reason: "signed-out" },
] as const)("$found wins over the held login and is never overwritten", async ({ stored, reason }) => {
  await holdRenewal()
  keychainWrites = "ok"
  expect(await platformStore().write(structuredClone(stored))).toBe(true)
  expect(await platformStore().read()).toEqual(stored)

  expect(await retry()).toMatchObject({ state: "dropped", reason })

  expect(inKeychain()).toEqual(stored.claudeAiOauth)
  expect(keychain.writeMacosCredential).toHaveBeenCalledTimes(2)
  expect(timers.armed()).toEqual([])
})

test("a sign-in that lands while a retry waits for the publication lock is not overwritten", async () => {
  await holdRenewal()
  keychainWrites = "ok"
  const read = spyOn(keychain, "readMacosCredential")
  const before = keychainItem!
  read.mockImplementationOnce(async () => {
    setKeychain(login("other", Date.now() + HOUR))
    return { ok: true, value: before }
  })

  expect(await retry()).toMatchObject({ state: "dropped", reason: "grant-changed" })
  expect(inKeychain()).toMatchObject({ refreshToken: "refresh-other" })
  expect((await platformStore().read())?.claudeAiOauth.refreshToken).toBe("refresh-other")
})

test("exiting waits for a renewal still at the endpoint and saves what the store first refused", async () => {
  const exchange = globalThis.fetch
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
    asked.resolve()
    await answer.promise
    return exchange(...args)
  }, { preconnect: originalFetch.preconnect })
  keychainWrites = "failing"
  void refreshOAuthToken(platformStore())
  await asked.promise

  const settled = settleClaudeRenewals({ budgetMs: 20_000 })
  answer.resolve()
  const again = await timers.next(1_000)
  keychainWrites = "ok"
  again.run()

  expect(await settled).toBe(0)
  expect(inKeychain()).toMatchObject({ refreshToken: "refresh-1" })
})

test("exiting with a store that stays unusable ends with its budget and reports the login", async () => {
  await holdRenewal()

  expect(await settleClaudeRenewals({ budgetMs: 1 })).toBe(1)

  expect(notices.at(-1)).toMatchObject({ state: "unsaved-at-exit", key: platformStore().refreshKey! })
})

test("exiting reports a renewal the endpoint has not answered", async () => {
  const asked = Promise.withResolvers<void>()
  globalThis.fetch = Object.assign(async () => {
    asked.resolve()
    return new Promise<Response>(() => {})
  }, { preconnect: originalFetch.preconnect })
  void refreshOAuthToken(platformStore())
  await asked.promise

  expect(await settleClaudeRenewals({ budgetMs: 1 })).toBe(1)

  expect(notices).toEqual([{ state: "unanswered-at-exit", key: platformStore().refreshKey! }])
})

test("exiting does not report a renewal that has sent nothing yet", async () => {
  const reading = Promise.withResolvers<void>()
  spyOn(keychain, "readMacosCredential").mockImplementation(async () => {
    reading.resolve()
    return new Promise<never>(() => {})
  })
  void refreshOAuthToken(platformStore())
  await reading.promise

  expect(await settleClaudeRenewals({ budgetMs: 1 })).toBe(0)

  expect(notices).toEqual([])
  expect(endpoint.sent).toEqual([])
})

test("exiting reports a design token whose renewal is unanswered", async () => {
  const asked = Promise.withResolvers<void>()
  const path = join(root, "design-token.json")
  writeFileSync(path, JSON.stringify({ accessToken: "design-0", refreshToken: "design-refresh-0", expiresAt: 1 }))
  void getDesignAccessToken({ store: createFileDesignTokenStore(path), fetchFn: async () => { asked.resolve(); return new Promise<Response>(() => {}) } })
  await asked.promise

  expect(await settleClaudeRenewals({ budgetMs: 1 })).toBe(1)
  expect(notices).toEqual([{ state: "unanswered-at-exit", key: `design-token:${path}` }])
})

test.each(["GET /v1/models", "POST /profiles/work/refresh"])("a 401 on %s marks the held token as refused", async route => {
  await holdRenewal()
  const exchange = globalThis.fetch
  const used: string[] = []
  globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
    if (String(args[0]) === TOKEN_URL) return exchange(...args)
    if (!String(args[0]).includes("/v1/models")) return new Response(null, { status: 503 })
    const bearer = new Headers(args[1]?.headers).get("authorization") ?? ""
    used.push(bearer)
    return bearer === "Bearer access-2" ? Response.json({ data: [], has_more: false }) : new Response(null, { status: 401 })
  }, { preconnect: originalFetch.preconnect })
  process.env.MERIDIAN_CLAUDE_PATH = "/usr/bin/false"
  const { app, closeBackend } = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles: [{ id: "work", claudeConfigDir: profileDir() }] })
  const [method, path] = route.split(" ") as [string, string]
  try {
    await (await app.fetch(new Request(`http://localhost${path}`, { method, headers: { "x-meridian-profile": "work", origin: "http://localhost", host: "localhost", "sec-fetch-site": "same-origin" } }))).text()
  } finally {
    await closeBackend?.()
  }

  expect(used).toEqual(["Bearer access-1", "Bearer access-2"])
  expect(endpoint.sent).toEqual(["refresh-0", "refresh-1"])
})

test("closing the proxy saves a held login, and the diagnostic log follows it by profile name", async () => {
  // Started read-only so the instance arms no credential timers of its own.
  process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
  const known = new Set(diagnosticLog.getRecent({ category: "auth" }))
  const proxy = await startProxyServer({ backend: "claude", host: "127.0.0.1", port: 0, silent: true,
    profiles: [{ id: "held-profile", claudeConfigDir: profileDir() }] })
  delete process.env.MERIDIAN_CREDENTIALS_READONLY
  try {
    await holdRenewal()
    keychainWrites = "ok"
  } finally {
    await proxy.close()
  }

  expect(inKeychain()).toMatchObject({ refreshToken: "refresh-1" })
  const logged = diagnosticLog.getRecent({ category: "auth" }).filter(entry => !known.has(entry))
  const custody = logged.filter(entry => /renewed its login|saved its renewed login/.test(entry.message)).reverse()
  expect(custody.map(entry => entry.level)).toEqual(["warn", "info"])
  for (const entry of custody) {
    expect(entry.message).toContain('"held-profile"')
    expect(entry.message).not.toMatch(/(?:access|refresh)-\d/)
  }
})

test("closing the proxy joins the renewal its sweep has at the endpoint and starts no other", async () => {
  const dirs = ["first", "second"].map(id => join(root, id))
  const items = new Map(dirs.map((dir, i) => [configDirToKeychainService(dir), Buffer.from(JSON.stringify(login(i)))]))
  spyOn(keychain, "readMacosCredential").mockImplementation(async ({ service }) => {
    const value = items.get(service)
    return value ? { ok: true, value } : { ok: false, kind: "not-found" }
  })
  spyOn(keychain, "writeMacosCredential").mockImplementation(async ({ service }, value) => {
    items.set(service, Buffer.from(value))
    return { ok: true }
  })
  const exchange = globalThis.fetch
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
    if (String(args[0]) !== TOKEN_URL) return new Response(null, { status: 503 })
    asked.resolve()
    await answer.promise
    return exchange(...args)
  }, { preconnect: originalFetch.preconnect })

  const proxy = await startProxyServer({ backend: "claude", host: "127.0.0.1", port: 0, silent: true,
    profiles: dirs.map((dir, i) => ({ id: `sweep-${i}`, claudeConfigDir: dir })) })
  await asked.promise
  const closed = proxy.close()
  answer.resolve()
  await closed

  expect(endpoint.sent).toEqual(["refresh-0"])
  const saved: CredentialsFile = JSON.parse(String(items.get(configDirToKeychainService(dirs[0]!))))
  expect(saved.claudeAiOauth.refreshToken).toBe("refresh-1")
})

test("/profiles/list says when the login it describes is not in the store yet", async () => {
  process.env.MERIDIAN_CLAUDE_PATH = "/usr/bin/false"
  const { app, closeBackend } = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles: [{ id: "work", claudeConfigDir: profileDir() }] })
  const listed = async () => {
    const body = await (await app.fetch(new Request("http://localhost/profiles/list"))).json() as { profiles: Array<Record<string, unknown>> }
    return body.profiles.find(entry => entry.id === "work")
  }
  try {
    await holdRenewal()
    const held = await listed()
    expect(held).toMatchObject({ renewalUnsaved: true })
    expect(Number(held?.accessTokenExpiresAt)).toBeGreaterThan(Date.now() + HOUR)

    keychainWrites = "ok"
    await retry()
    expect(await listed()).toMatchObject({ renewalUnsaved: false })
  } finally {
    await closeBackend?.()
  }
})

test("/health counts a login renewed by this process as logged in while it is unsaved, until upstream refuses it", async () => {
  process.env.MERIDIAN_CLAUDE_PATH = "/usr/bin/false"
  const { app, closeBackend } = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles: [{ id: "work", claudeConfigDir: profileDir() }] })
  const health = async () => await (await app.fetch(new Request("http://localhost/health"))).json()
  try {
    await holdRenewal()
    for (const reads of ["ok", "failing"] as const) {
      keychainReads = reads
      expect(await health()).toMatchObject({ status: "healthy", auth: { loggedIn: true, loginState: "authenticated", credentialSource: "own" } })
    }
    noteClaudeTokenRejected(platformStore(), "access-1")
    expect(await health()).toMatchObject({ status: "degraded", auth: { loggedIn: null, loginState: "unverified" } })
  } finally {
    await closeBackend?.()
  }
})

test("/health does not vouch for a held login that has run out, or for another login in the store", async () => {
  process.env.MERIDIAN_CLAUDE_PATH = "/usr/bin/false"
  const { app, closeBackend } = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles: [{ id: "work", claudeConfigDir: profileDir() }] })
  const loggedIn = async () => (await (await app.fetch(new Request("http://localhost/health"))).json() as { auth: { loggedIn: unknown } }).auth.loggedIn
  try {
    endpoint.lifetimeMs = -1_000
    await holdRenewal()
    expect(await loggedIn()).toBeNull()

    endpoint.lifetimeMs = 8 * HOUR
    expect(await ensureFreshToken(platformStore())).toBe(true)
    expect(await loggedIn()).toBe(true)
    setKeychain(login("other", Date.now() + HOUR))
    await platformStore().readStored!()
    expect(await loggedIn()).toBeNull()
  } finally {
    await closeBackend?.()
  }
})

test("a read-only instance neither renews nor holds anything", async () => {
  process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
  const refused = spyOn(console, "error").mockImplementation(() => {})
  try {
    expect(await refreshOAuthToken(platformStore())).toBe(false)
    expect(await ensureFreshToken(platformStore())).toBe(false)
  } finally {
    refused.mockRestore()
  }

  expect(endpoint.sent).toEqual([])
  expect(await platformStore().read()).toMatchObject({ claudeAiOauth: { refreshToken: "refresh-0" } })
  expect(await settleClaudeRenewals({ budgetMs: 20_000 })).toBe(0)
})

test("a held login follows its profile's rename, and goes with its removal", async () => {
  if (process.getuid?.() === 0) return
  setCredentialStorePlatformForTests("linux")
  const profilesDir = join(root, "profiles")
  const configFile = join(root, "profiles.json")
  const file = (id: string) => configDirToCredentialsFile(join(profilesDir, id))
  mkdirSync(join(profilesDir, "work"), { recursive: true })
  writeFileSync(file("work"), JSON.stringify(login(0)))
  writeFileSync(configFile, JSON.stringify([{ id: "work", claudeConfigDir: join(profilesDir, "work") }]))
  chmodSync(file("work"), 0o444)
  expect(await refreshOAuthToken(createPlatformCredentialStore({ claudeConfigDir: join(profilesDir, "work") }))).toBe(true)

  expect(applyProfileRename("work", "employer", { profilesDir, configFile }).ok).toBe(true)
  expect(await retry()).toMatchObject({ state: "retrying", key: `file:${file("employer")}` })
  const renamed = createPlatformCredentialStore({ claudeConfigDir: join(profilesDir, "employer") })
  expect((await renamed.read())?.claudeAiOauth.refreshToken).toBe("refresh-1")

  expect(applyProfileRemove("employer", { profilesDir, configFile }).ok).toBe(true)
  expect(await renamed.read()).toBeNull()
  expect(timers.armed()).toEqual([])
  expect(existsSync(join(profilesDir, "employer"))).toBe(false)
})

test.each(["rename", "remove"] as const)("a profile whose renewal is at the endpoint refuses to %s until it is done", async change => {
  setCredentialStorePlatformForTests("linux")
  // Where the routes look: the profiles beside this instance's settings.
  const profilesDir = join(root, "config", "profiles")
  const configFile = join(root, "config", "profiles.json")
  const dir = join(profilesDir, "work")
  mkdirSync(dir, { recursive: true })
  writeFileSync(configDirToCredentialsFile(dir), JSON.stringify(login(0)))
  writeFileSync(configFile, JSON.stringify([{ id: "work", claudeConfigDir: dir }]))
  const exchange = globalThis.fetch
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
    asked.resolve()
    await answer.promise
    return exchange(...args)
  }, { preconnect: originalFetch.preconnect })
  const { app, closeBackend } = createProxyServer({ port: 0, host: "127.0.0.1", silent: true })
  const request = () => app.fetch(new Request(`http://localhost/profiles/${change === "rename" ? "rename" : "claude/remove"}`, {
    method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost", "sec-fetch-site": "same-origin" },
    body: JSON.stringify(change === "rename" ? { from: "work", to: "employer" } : { profile: "work" }),
  }))
  const before = readFileSync(configFile, "utf8")
  const renewing = refreshOAuthToken(createPlatformCredentialStore({ claudeConfigDir: dir }))
  await asked.promise

  try {
    const refused = await request()
    expect(refused.status).toBe(409)
    expect(refused.headers.get("retry-after")).toBe("5")
    expect(await refused.json()).toMatchObject({ code: "renewal_in_progress" })
    expect(readFileSync(configFile, "utf8")).toBe(before)

    answer.resolve()
    expect(await renewing).toBe(true)
    expect(JSON.parse(readFileSync(configDirToCredentialsFile(dir), "utf8")).claudeAiOauth.refreshToken).toBe("refresh-1")
    expect((await request()).status).toBe(200)
    expect(existsSync(dir)).toBe(false)
  } finally {
    await closeBackend?.()
  }
})
