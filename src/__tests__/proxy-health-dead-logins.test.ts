/**
 * /health judges every Claude profile's login, not only the active one, so a
 * profile whose refresh was refused cannot hide behind a positive
 * `claude auth status`.
 *
 * Real credential files in temp directories, as in
 * profiles-list-login-lifetime.test.ts. Skipped on macOS, where credentials
 * live in the Keychain and a file fixture cannot stand in for them.
 */
import { describe, test, expect, mock, afterAll, spyOn } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { createOwnedCredentialStore } from "./modelsMock"

installSdkMock(() => ({
  query: () => (async function* () {})(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "proxy-health-dead-logins.test.ts")

installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
}))

import { resolveSdkModelDefaults } from "../proxy/models"

mock.module("../proxy/models", () => ({
  mapModelToClaudeModel: () => "sonnet",
  resolveClaudeExecutableAsync: async () => "claude",
  resolveSdkModelDefaults,
  getClaudeAuthStatusAsync: async () => ({ loggedIn: true, email: "test@test.com", subscriptionType: "max" }),
  getAuthCacheInfo: () => ({ lastCheckedAt: 0, lastSuccessAt: 0, isFailure: false }),
  hasExtendedContext: () => false,
  stripExtendedContext: (m: string) => m,
  isClosedControllerError: (e: unknown) => e instanceof Error && e.message.includes("controller is closed"),
  recordExtendedContextUnavailable: () => {},
  isExtendedContextKnownUnavailable: () => false,
}))

const { createProxyServer } = await import("../proxy/server")
const tokens = await import("../proxy/tokenRefresh")
const HOUR = 3_600_000
const root = mkdtempSync(join(tmpdir(), "meridian-health-dead-logins-"))
const fixtureStore = tokens.createPlatformCredentialStore
const ownedStores = spyOn(tokens, "createPlatformCredentialStore").mockImplementation(options =>
  options?.claudeConfigDir ? createOwnedCredentialStore(root, options.claudeConfigDir) : fixtureStore(options))
const { createPlatformCredentialStore } = tokens
const { noteRefreshRejected } = await import("../proxy/authLifecycle")

afterAll(() => {
  ownedStores.mockRestore()
  rmSync(root, { recursive: true, force: true })
})

function profileDir(name: string, oauth: Record<string, unknown>): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: oauth }))
  return dir
}

/** A login whose refresh was refused and whose last access token has run out. */
async function refusedLogin(name: string, at: number): Promise<string> {
  const dir = profileDir(name, { accessToken: "stale", refreshToken: `${name}-refresh`, expiresAt: at - 1 })
  await noteRefreshRejected(createPlatformCredentialStore({ claudeConfigDir: dir }).refreshKey, { at, detail: "invalid_grant" })
  return dir
}

async function health(profiles: { id: string; claudeConfigDir: string }[]) {
  const { app } = createProxyServer({ port: 0, host: "127.0.0.1", profiles, defaultProfile: profiles[0]!.id })
  const response = await app.fetch(new Request("http://localhost/health"))
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

describe("/health with dead Claude logins", () => {
  test.skipIf(process.platform === "darwin")("every login refused: unhealthy, naming each profile", async () => {
    const now = Date.now()
    const first = await refusedLogin("all-dead-a", now)
    const second = await refusedLogin("all-dead-b", now)

    const { status, body } = await health([{ id: "a", claudeConfigDir: first }, { id: "b", claudeConfigDir: second }])

    expect(status).toBe(503)
    expect(body).toMatchObject({
      status: "unhealthy",
      error: "No Claude login can authenticate: a (refresh refused), b (refresh refused). Run: claude login",
      claudeLogins: { profiles: 2, dead: [
        { profile: "a", reason: "refresh_rejected", firstUnauthedAt: now },
        { profile: "b", reason: "refresh_rejected", firstUnauthedAt: now },
      ] },
    })
    expect(body.warning).toBeUndefined()
  })

  test.skipIf(process.platform === "darwin")("one live login keeps it healthy and warns about the dead one", async () => {
    const now = Date.now()
    const live = profileDir("one-live", { accessToken: "fresh", refreshToken: "live-refresh", expiresAt: now + HOUR })
    const dead = await refusedLogin("one-dead", now)

    const { status, body } = await health([{ id: "live", claudeConfigDir: live }, { id: "dead", claudeConfigDir: dead }])

    expect(status).toBe(200)
    expect(body).toMatchObject({
      status: "healthy",
      warning: "Claude logins that cannot authenticate: dead (refresh refused)",
      claudeLogins: { profiles: 2, dead: [{ profile: "dead", reason: "refresh_rejected", firstUnauthedAt: now }] },
    })
  })

  test.skipIf(process.platform === "darwin")("a refused refresh still holding a live access token is not dead yet", async () => {
    const now = Date.now()
    const dir = profileDir("countdown", { accessToken: "still-good", refreshToken: "countdown-refresh", expiresAt: now + HOUR })
    await noteRefreshRejected(createPlatformCredentialStore({ claudeConfigDir: dir }).refreshKey, { at: now, detail: "invalid_grant" })

    const { status, body } = await health([{ id: "countdown", claudeConfigDir: dir }])

    expect(status).toBe(200)
    expect(body).toMatchObject({ status: "healthy", claudeLogins: { profiles: 1, dead: [] } })
  })

  test.skipIf(process.platform === "darwin")("a wiped credential is a dead login", async () => {
    const now = Date.now()
    const live = profileDir("wiped-live", { accessToken: "fresh", refreshToken: "wiped-live-refresh", expiresAt: now + HOUR })
    const wiped = profileDir("wiped", { accessToken: "", refreshToken: "", expiresAt: 0 })

    const { body } = await health([{ id: "live", claudeConfigDir: live }, { id: "wiped", claudeConfigDir: wiped }])

    expect(body).toMatchObject({
      status: "healthy",
      warning: "Claude logins that cannot authenticate: wiped (signed out)",
      claudeLogins: { dead: [{ profile: "wiped", reason: "credentials_cleared" }] },
    })
  })
})
