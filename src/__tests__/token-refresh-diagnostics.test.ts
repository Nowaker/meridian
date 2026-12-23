import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { settleAuthLifecycleWrites } from "../proxy/authLifecycle"
import * as keychain from "../proxy/macosCredentialCommand"
import { configDirToCredentialsFile, createPlatformCredentialStore, refreshOAuthToken, resetInflightRefresh, setCredentialStorePlatformForTests } from "../proxy/tokenRefresh"
import { installLoggerMock, setLoggerMock } from "./loggerMock"

const originalFetch = globalThis.fetch
const environmentKeys = ["MERIDIAN_CONFIG_DIR", "MERIDIAN_CREDENTIALS_READONLY"] as const
const originalEnvironment = environmentKeys.map(key => process.env[key])
const sentGrant = "synthetic-sent-refresh-grant"
const rotatedGrant = "synthetic-rotated-refresh-grant"
const accessToken = "synthetic-access-credential"
const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16)

let root: string
let dir: string
let file: string
const logged: Array<{ event: string; fields?: Record<string, unknown> }> = []
const stderr: string[] = []

installLoggerMock(() => ({ claudeLog: (event: string, fields?: Record<string, unknown>) => { logged.push({ event, fields }) } }))
afterAll(() => setLoggerMock(() => ({})))

function credentials(refreshToken: string) {
  return { claudeAiOauth: { refreshToken, accessToken, expiresAt: 1, subscriptionType: "max", rateLimitTier: "standard", planCheckedAt: Date.now() } }
}

function mockRefresh(reply: () => Response) {
  globalThis.fetch = Object.assign(async (url: string | URL | Request) => {
    if (String(url) !== "https://platform.claude.com/v1/oauth/token") throw new Error("Unexpected synthetic test fetch")
    return reply()
  }, { preconnect: originalFetch.preconnect })
}

function events(name: string): unknown[] {
  return logged.filter(entry => entry.event === name).map(entry => entry.fields)
}

function expectPrivateDiagnostics() {
  const output = JSON.stringify(logged) + stderr.join("\n")
  for (const value of [dir, sentGrant, rotatedGrant, accessToken]) expect(output).not.toContain(value)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "meridian-refresh-diagnostics-"))
  dir = join(root, "private-profile-source")
  mkdirSync(dir)
  file = configDirToCredentialsFile(dir)
  writeFileSync(file, JSON.stringify(credentials(sentGrant)))
  process.env.MERIDIAN_CONFIG_DIR = root
  process.env.MERIDIAN_CREDENTIALS_READONLY = "0"
  setCredentialStorePlatformForTests("linux")
  logged.length = 0
  stderr.length = 0
  spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")) })
  mockRefresh(() => { throw new Error("Unexpected synthetic test refresh") })
})

afterEach(async () => {
  resetInflightRefresh()
  await settleAuthLifecycleWrites()
  spyOn(console, "error").mockRestore()
  globalThis.fetch = originalFetch
  setCredentialStorePlatformForTests(null)
  environmentKeys.forEach((key, i) => {
    const value = originalEnvironment[i]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
  rmSync(root, { recursive: true, force: true })
})

test.each([rotatedGrant, undefined])("refresh fingerprints the sent and persisted grant (replacement %s)", async (replacement) => {
  mockRefresh(() => Response.json({ access_token: accessToken, refresh_token: replacement, expires_in: 3_600 }))
  const store = createPlatformCredentialStore({ claudeConfigDir: dir })

  expect(await refreshOAuthToken(store)).toBe(true)

  const persisted = replacement ?? sentGrant
  expect(await store.read()).toMatchObject({ claudeAiOauth: { refreshToken: persisted } })
  expect(events("token_refresh.success")).toEqual([expect.objectContaining({
    pid: process.pid, sentRefreshTokenId: fingerprint(sentGrant), refreshTokenId: fingerprint(persisted),
  })])
  expect(events("token_refresh.store_written")).toEqual([expect.objectContaining({
    backend: "file", writerKind: "meridian", writerPid: process.pid, refreshTokenId: fingerprint(persisted),
  })])
  expectPrivateDiagnostics()
})

test("a rejection fingerprints the sent grant, not the external replacement read after it", async () => {
  mockRefresh(() => {
    writeFileSync(file, JSON.stringify(credentials(rotatedGrant)))
    return Response.json({ error: { type: "invalid_grant", message: sentGrant } }, { status: 400 })
  })
  const store = createPlatformCredentialStore({ claudeConfigDir: dir })

  expect(await refreshOAuthToken(store)).toBe(false)
  await settleAuthLifecycleWrites()

  expect(events("token_refresh.bad_response")).toEqual([expect.objectContaining({
    pid: process.pid, status: 400, reason: "invalid_grant", refreshTokenId: fingerprint(sentGrant),
  })])
  expect(events("token_refresh.rotated_elsewhere")).toEqual([expect.objectContaining({ refreshTokenId: fingerprint(sentGrant) })])
  expect(events("token_refresh.rotated_elsewhere")[0]).not.toHaveProperty("writerPid")
  expect(events("token_refresh.store_written")).toEqual([])
  expectPrivateDiagnostics()
})

test("rejection diagnostics do not echo an unrecognized OAuth error even if it looks like a code", async () => {
  const reflected = "synthetic_sensitive_error_text"
  mockRefresh(() => Response.json({ error: reflected, error_description: dir }, { status: 400 }))

  expect(await refreshOAuthToken(createPlatformCredentialStore({ claudeConfigDir: dir }))).toBe(false)

  expect(events("token_refresh.bad_response")).toEqual([expect.objectContaining({
    status: 400, reason: "other", refreshTokenId: fingerprint(sentGrant),
  })])
  expect(JSON.stringify(logged)).not.toContain(reflected)
  expectPrivateDiagnostics()
})

test("an unreadable replacement suppresses publication without claiming a write or revealing its path", async () => {
  mockRefresh(() => {
    renameSync(file, join(dir, "previous"))
    mkdirSync(file)
    return Response.json({ access_token: accessToken, refresh_token: rotatedGrant, expires_in: 3_600 })
  })

  expect(await refreshOAuthToken(createPlatformCredentialStore({ claudeConfigDir: dir }))).toBe(true)

  expect(events("token_refresh.renewal_custody")).toEqual([expect.objectContaining({
    state: "held", reason: "unverified", refreshTokenId: fingerprint(rotatedGrant),
  })])
  expect(events("token_refresh.publication_skipped")).toEqual([expect.objectContaining({ reason: "unverified" })])
  expect(events("token_refresh.file_write_failed")).toEqual([])
  expect(events("token_refresh.store_written")).toEqual([])
  expect(events("token_refresh.success")).toEqual([])
  expectPrivateDiagnostics()
})

test("a malformed credential read does not reveal its path or parser text", async () => {
  writeFileSync(file, `${sentGrant}!`)

  expect(await createPlatformCredentialStore({ claudeConfigDir: dir }).read()).toBeNull()

  expect(events("token_refresh.file_read_failed")).toEqual([expect.objectContaining({ reason: "invalid-json" })])
  expectPrivateDiagnostics()
})

test("a read-only store refusal does not report a write or name the source path", async () => {
  process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
  const store = createPlatformCredentialStore({ claudeConfigDir: dir })

  expect(await store.write(credentials(rotatedGrant))).toBe(false)

  expect(readFileSync(file, "utf-8")).toContain(sentGrant)
  expect(stderr.join("\n")).toContain("REFUSED credential write")
  expect(events("token_refresh.store_written")).toEqual([])
  expectPrivateDiagnostics()
})

test("a successful Keychain store write identifies the Apple tool without claiming its PID", async () => {
  setCredentialStorePlatformForTests("darwin")
  const write = spyOn(keychain, "writeMacosCredential").mockResolvedValue({ ok: true })
  try {
    expect(await createPlatformCredentialStore({ claudeConfigDir: dir }).write(credentials(rotatedGrant))).toBe(true)

    expect(events("token_refresh.store_written")).toEqual([expect.objectContaining({
      backend: "keychain", writerKind: "apple-security", refreshTokenId: fingerprint(rotatedGrant),
    })])
    expect(events("token_refresh.store_written")[0]).not.toHaveProperty("writerPid")
    expectPrivateDiagnostics()
  } finally {
    write.mockRestore()
  }
})
