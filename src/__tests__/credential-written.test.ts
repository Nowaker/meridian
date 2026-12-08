/**
 * `onCredentialWritten`: the announcement the auth-status cache listens to
 * (authStatusInvalidation.ts), so a token refresh drops the profile's cached
 * `claude auth status` answer. File-backed stores in throwaway directories
 * only; credential values are fabricated placeholders.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPlatformCredentialStore, onCredentialWritten, setCredentialStorePlatformForTests } from "../proxy/tokenRefresh"

const FLAG = "MERIDIAN_CREDENTIALS_READONLY"
const CREDENTIALS = {
  claudeAiOauth: { accessToken: "placeholder-access", refreshToken: "placeholder-refresh", expiresAt: Date.now() + 3_600_000 },
}

describe("onCredentialWritten", () => {
  let dir: string
  let savedFlag: string | undefined

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "meridian-credential-written-"))
    savedFlag = process.env[FLAG]
    delete process.env[FLAG]
    setCredentialStorePlatformForTests("linux")
  })

  afterEach(() => {
    setCredentialStorePlatformForTests(null)
    if (savedFlag === undefined) delete process.env[FLAG]
    else process.env[FLAG] = savedFlag
    rmSync(dir, { recursive: true, force: true })
  })

  it("announces a successful write with the store's key", async () => {
    const store = createPlatformCredentialStore({ claudeConfigDir: dir })
    const heard: string[] = []
    const stop = onCredentialWritten(key => heard.push(key))
    try {
      expect(await store.write(CREDENTIALS)).toBe(true)
    } finally {
      stop()
    }
    expect(heard).toEqual([store.refreshKey!])
  })

  it("announces nothing for a write the read-only mode refuses", async () => {
    process.env[FLAG] = "1"
    const store = createPlatformCredentialStore({ claudeConfigDir: dir })
    const heard: string[] = []
    const stop = onCredentialWritten(key => heard.push(key))
    const errorSpy = spyOn(console, "error").mockImplementation(() => {})
    try {
      expect(await store.write(CREDENTIALS)).toBe(false)
    } finally {
      errorSpy.mockRestore()
      stop()
    }
    expect(heard).toEqual([])
  })

  it("stops announcing to a listener once it unsubscribes", async () => {
    const store = createPlatformCredentialStore({ claudeConfigDir: dir })
    const heard: string[] = []
    onCredentialWritten(key => heard.push(key))()
    expect(await store.write(CREDENTIALS)).toBe(true)
    expect(heard).toEqual([])
  })

  it("keeps the write successful when a listener throws", async () => {
    const store = createPlatformCredentialStore({ claudeConfigDir: dir })
    const stop = onCredentialWritten(() => { throw new Error("listener failure") })
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(await store.write(CREDENTIALS)).toBe(true)
      expect(warnSpy.mock.calls.some(call => String(call[0]).includes("Credential write listener failed"))).toBe(true)
    } finally {
      warnSpy.mockRestore()
      stop()
    }
  })
})
