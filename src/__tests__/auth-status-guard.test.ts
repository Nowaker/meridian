/**
 * When `claude auth status` may run. The CLI renews a stored login by itself
 * once its access token has about five minutes left (measured, 2.1.354), and
 * can lose it that way, so Meridian does not start it on such a login.
 *
 * A stand-in `claude` records its runs; stores are files in a scratch directory.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCli } from "../../bin/cli"
import { noteAuthLogin, noteRefreshRejected } from "../proxy/authLifecycle"
import * as keychain from "../proxy/macosCredentialCommand"
import * as inspection from "../proxy/macosCredentialInspection"
import { getAuthCacheInfo, getClaudeAuthStatusAsync, invalidateClaudeAuthStatus, pendingAuthStatusRefresh, recheckClaudeAuthStatus, resetCachedClaudeAuthStatus, resetCachedClaudePath } from "../proxy/models"
import { profileList } from "../proxy/profileCli"
import { reconcileClaudeProfileAuth } from "../proxy/profileLoginState"
import { resetDiskProfileDiscovery } from "../proxy/profiles"
import { configDirToCredentialsFile, createPlatformCredentialStore, refreshOAuthToken, resetInflightRefresh, setCredentialStorePlatformForTests } from "../proxy/tokenRefresh"
import { DEFAULT_PROXY_CONFIG } from "../proxy/types"

const MINUTE = 60_000
const environment = ["MERIDIAN_CONFIG_DIR", "MERIDIAN_CLAUDE_PATH", "MERIDIAN_CREDENTIALS_READONLY", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const
const originalFetch = globalThis.fetch
let root: string
let saved: ReadonlyArray<string | undefined>
let profile: string

const dir = () => join(root, "login")
const env = () => ({ CLAUDE_CONFIG_DIR: dir() })
const runs = () => existsSync(join(root, "runs")) ? readFileSync(join(root, "runs"), "utf8").trim().split("\n") : []
const store = () => createPlatformCredentialStore({ claudeConfigDir: dir() })

function storeLogin(expiresInMs: number, refreshToken = "synthetic-refresh"): void {
  writeFileSync(configDirToCredentialsFile(dir()), JSON.stringify({ claudeAiOauth: {
    accessToken: refreshToken && "synthetic-access", refreshToken, expiresAt: Date.now() + expiresInMs, subscriptionType: "max", rateLimitTier: "standard", planCheckedAt: Date.now(),
  } }))
}

function claudeAnswers(loggedIn: boolean): void {
  writeFileSync(join(root, "answer"), JSON.stringify({ loggedIn, email: "synthetic@example.invalid", subscriptionType: "max" }))
}

/** One read, and the check it started, if any. */
async function status(overrides: Record<string, string> = env()) {
  const first = await getClaudeAuthStatusAsync(profile, overrides)
  await pendingAuthStatusRefresh(profile)
  return first
}

async function state() {
  const auth = await status()
  return reconcileClaudeProfileAuth(auth, { id: profile, type: "claude-max", env: env() }, { check: getAuthCacheInfo(profile), egressUnreachable: false, store: store() })
}

beforeEach(() => {
  saved = environment.map(key => process.env[key])
  for (const key of environment) delete process.env[key]
  root = mkdtempSync(join(tmpdir(), "meridian-auth-status-guard-"))
  mkdirSync(dir())
  profile = `guard-${crypto.randomUUID()}`
  process.env.MERIDIAN_CONFIG_DIR = join(root, "config")
  process.env.MERIDIAN_CLAUDE_PATH = join(root, "claude")
  writeFileSync(process.env.MERIDIAN_CLAUDE_PATH, `#!/bin/sh
echo "$* storage=\${CLAUDE_SECURESTORAGE_CONFIG_DIR:-own}" >> "${root}/runs"
cat "${root}/answer"
`, { mode: 0o755 })
  claudeAnswers(true)
  setCredentialStorePlatformForTests("linux")
  resetCachedClaudePath()
  resetCachedClaudeAuthStatus()
  globalThis.fetch = Object.assign(async () => { throw new Error("Unexpected synthetic fetch") }, { preconnect: originalFetch.preconnect })
})

afterEach(() => {
  resetInflightRefresh()
  resetCachedClaudeAuthStatus()
  resetCachedClaudePath()
  setCredentialStorePlatformForTests(null)
  globalThis.fetch = originalFetch
  environment.forEach((key, i) => {
    const value = saved[i]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
  rmSync(root, { recursive: true, force: true })
})

test("the check runs on a login with time to spare, and on none", async () => {
  storeLogin(11 * MINUTE)
  expect((await status())?.loggedIn).toBe(true)
  expect(runs()).toEqual(["auth status storage=own"])

  rmSync(configDirToCredentialsFile(dir()))
  claudeAnswers(false)
  invalidateClaudeAuthStatus(profile)
  await status()
  expect(runs()).toHaveLength(2)
  expect((await getClaudeAuthStatusAsync(profile, env()))?.loggedIn).toBe(false)
})

test.each([9 * MINUTE, -MINUTE])("the check does not run on a login with %d ms left, and its last answer is neither renewed nor turned into a logout", async left => {
  storeLogin(8 * 60 * MINUTE)
  await status()
  const confirmed = getAuthCacheInfo(profile)
  expect((await state()).state).toBe("authenticated")

  storeLogin(left)
  invalidateClaudeAuthStatus(profile)
  for (const read of [status, () => recheckClaudeAuthStatus(profile, env())]) {
    expect(await read()).toMatchObject({ loggedIn: true, email: "synthetic@example.invalid" })
  }

  expect(runs()).toHaveLength(1)
  expect(getAuthCacheInfo(profile)).toMatchObject({ lastSuccessAt: confirmed.lastSuccessAt, isFailure: false, revalidating: true })
  expect(await state()).toMatchObject({ state: "unverified", auth: { loggedIn: true } })

  storeLogin(8 * 60 * MINUTE)
  invalidateClaudeAuthStatus(profile)
  await status()
  expect(runs()).toHaveLength(2)
  expect(getAuthCacheInfo(profile)).not.toHaveProperty("revalidating")
})

test("a skipped check never repeats an old logout for a login that is stored now", async () => {
  claudeAnswers(false)
  await status()
  storeLogin(9 * MINUTE)
  invalidateClaudeAuthStatus(profile)

  expect(await status()).toBeNull()
  expect((await state()).state).toBe("unverified")
  expect(runs()).toHaveLength(1)
})

test("a login whose renewal was refused still needs a login once its token has run out", async () => {
  storeLogin(-MINUTE)
  await noteAuthLogin(store().refreshKey, { refreshToken: "synthetic-refresh" })
  await noteRefreshRejected(store().refreshKey, { detail: "invalid_grant", refreshToken: "synthetic-refresh" })

  expect(await state()).toMatchObject({ state: "needs_login", auth: { loggedIn: false } })
  expect(runs()).toEqual([])
})

test("the check does not run while a renewal is under way or waiting to be saved", async () => {
  storeLogin(8 * 60 * MINUTE)
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<Response>()
  globalThis.fetch = Object.assign(async () => { asked.resolve(); return answer.promise }, { preconnect: originalFetch.preconnect })
  const refusing = { ...store(), write: async () => false }
  const renewing = refreshOAuthToken(refusing)
  await asked.promise
  await status()
  expect(runs()).toEqual([])

  answer.resolve(Response.json({ access_token: "synthetic-renewed", refresh_token: "synthetic-renewed-refresh", expires_in: 28_800 }))
  expect(await renewing).toBe(true)
  invalidateClaudeAuthStatus(profile)
  await status()
  expect(runs()).toEqual([])
})

test("a setup token is checked as before, and an API key without letting the CLI see a login it could renew", async () => {
  storeLogin(-MINUTE)
  expect((await status({ ...env(), CLAUDE_CODE_OAUTH_TOKEN: "synthetic-setup" }))?.loggedIn).toBe(true)
  invalidateClaudeAuthStatus(profile)
  expect((await status({ ...env(), ANTHROPIC_API_KEY: "synthetic-key" }))?.loggedIn).toBe(true)

  expect(runs()).toHaveLength(2)
  expect(runs()[0]).toBe("auth status storage=own")
  expect(runs()[1]).toStartWith(`auth status storage=${join(root, "config")}`)

  storeLogin(8 * 60 * MINUTE)
  invalidateClaudeAuthStatus(profile)
  await status({ ...env(), ANTHROPIC_API_KEY: "synthetic-key" })
  expect(runs()[2]).toBe("auth status storage=own")
})

/** What `meridian` prints when it starts on this login. */
async function startupWarnings(): Promise<string> {
  process.env.CLAUDE_CONFIG_DIR = dir()
  const printed = spyOn(console, "error").mockImplementation(() => {})
  let started = 0
  try {
    await runCli(async () => {
      started++
      return { server: createServer(), config: DEFAULT_PROXY_CONFIG, close: async () => {} }
    })
    expect(started).toBe(1)
    return printed.mock.calls.flat().join("\n")
  } finally {
    printed.mockRestore()
    resetDiskProfileDiscovery()
  }
}

test("the check at startup does not run on a login it could renew", async () => {
  claudeAnswers(false)
  storeLogin(-MINUTE)
  const warnings = await startupWarnings()
  expect(runs()).toEqual([])
  expect(warnings).toContain("its access token has expired")
  expect(warnings).not.toContain("claude login")

  storeLogin(60 * MINUTE)
  expect(await startupWarnings()).toContain("claude login")
  expect(runs()).toEqual(["auth status storage=own"])
})

test("startup still asks for a new login when the stored one was refused and has run out", async () => {
  storeLogin(-MINUTE)
  await noteAuthLogin(store().refreshKey, { refreshToken: "synthetic-refresh" })
  await noteRefreshRejected(store().refreshKey, { refreshToken: "synthetic-refresh", detail: "invalid_grant" })
  expect(await startupWarnings()).toContain("claude login")
  expect(runs()).toEqual([])
})

test("startup hides a login the CLI could renew from an API-key check", async () => {
  storeLogin(-MINUTE)
  process.env.ANTHROPIC_API_KEY = "synthetic-key"
  expect(await startupWarnings()).not.toContain("claude login")
  expect(runs()).toEqual([`auth status storage=${join(root, "config", "no-claude-login")}`])
})

test("an API key in Meridian's own environment counts like a profile's", async () => {
  storeLogin(-MINUTE)
  process.env.ANTHROPIC_API_KEY = "synthetic-key"
  expect((await status())?.loggedIn).toBe(true)
  expect(runs()).toEqual([`auth status storage=${join(root, "config", "no-claude-login")}`])
})

test("an API-key check is skipped, not failed, when the login cannot be hidden from it", async () => {
  storeLogin(-MINUTE)
  writeFileSync(process.env.MERIDIAN_CONFIG_DIR!, "a file where the config directory goes")
  expect(await status({ ...env(), ANTHROPIC_API_KEY: "synthetic-key" })).toBeNull()
  expect(runs()).toEqual([])
})

test("a Keychain login Meridian knows but cannot read is not checked; a missing one is", async () => {
  setCredentialStorePlatformForTests("darwin")
  const read = spyOn(keychain, "readMacosCredential").mockResolvedValue({ ok: false, kind: "precheck-failed" })
  const inspect = spyOn(inspection, "inspectMacosCredential").mockResolvedValue("unavailable")
  try {
    // Nothing says there is a login: checked as ever.
    await status()
    expect(runs()).toHaveLength(1)

    resetCachedClaudeAuthStatus()
    await noteAuthLogin(store().refreshKey, { refreshToken: "synthetic-refresh" })
    expect(await status()).toBeNull()
    expect(runs()).toHaveLength(1)

    read.mockResolvedValue({ ok: false, kind: "not-found" })
    inspect.mockResolvedValue("absent")
    invalidateClaudeAuthStatus(profile)
    await status()
    expect(runs()).toHaveLength(2)
  } finally {
    read.mockRestore()
    inspect.mockRestore()
  }
})

test("meridian profile list says why it did not check, and names a refused login", async () => {
  mkdirSync(process.env.MERIDIAN_CONFIG_DIR!)
  const lines: string[] = []
  const log = spyOn(console, "log").mockImplementation((line: string) => { lines.push(line) })
  const listed = async () => {
    lines.length = 0
    writeFileSync(join(process.env.MERIDIAN_CONFIG_DIR!, "profiles.json"), JSON.stringify([{ id: "work", claudeConfigDir: dir() }]))
    await profileList()
    return lines.find(line => line.includes("work")) ?? ""
  }
  try {
    storeLogin(9 * MINUTE)
    expect(await listed()).toContain("not checked")
    storeLogin(-MINUTE)
    await noteAuthLogin(store().refreshKey, { refreshToken: "synthetic-refresh" })
    await noteRefreshRejected(store().refreshKey, { detail: "invalid_grant", refreshToken: "synthetic-refresh" })
    expect(await listed()).toContain("not logged in")
    expect(runs()).toEqual([])

    storeLogin(8 * 60 * MINUTE)
    expect(await listed()).toContain("synthetic@example.invalid")
    expect(runs()).toHaveLength(1)
  } finally {
    log.mockRestore()
  }
})
