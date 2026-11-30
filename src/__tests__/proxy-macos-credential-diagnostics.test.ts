import * as nodeServer from "@hono/node-server"
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as keychain from "../proxy/macosCredentialCommand"
import { startProxyServer } from "../proxy/server"
import * as tokens from "../proxy/tokenRefresh"
import { diagnosticLog } from "../telemetry"

const { configDirToKeychainService, createPlatformCredentialStore, setCredentialStorePlatformForTests } = tokens
const listenerConfig = { backend: "claude", host: "127.0.0.1", port: 0, silent: true } as const
const syntheticCredential = "synthetic-private-credential-bytes"
const envKeys = ["MERIDIAN_CONFIG_DIR", "MERIDIAN_SESSION_DIR", "MERIDIAN_CREDENTIALS_READONLY", "MERIDIAN_NO_UPDATE_CHECK"] as const
let root: string
let originalEnv: ReadonlyArray<readonly [typeof envKeys[number], string | undefined]>

function newAuthLogs() {
  const previous = new Set(diagnosticLog.getRecent({ category: "auth" }))
  return () => diagnosticLog.getRecent({ category: "auth" }).filter(entry => !previous.has(entry))
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "meridian-macos-credential-diagnostics-"))
  originalEnv = envKeys.map(key => [key, process.env[key]])
  Object.assign(process.env, {
    MERIDIAN_CONFIG_DIR: join(root, "meridian"),
    MERIDIAN_SESSION_DIR: join(root, "sessions"),
    MERIDIAN_CREDENTIALS_READONLY: "1",
    MERIDIAN_NO_UPDATE_CHECK: "1",
  })
  setCredentialStorePlatformForTests("darwin")
})

afterEach(() => {
  setCredentialStorePlatformForTests(null)
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true })
})

test("credential access adds one sanitized auth warning for the profiles that use that store", async () => {
  const claudeConfigDir = join(root, "private-claude-config")
  const service = configDirToKeychainService(claudeConfigDir)
  const secondProfileId = "diagnostic-alias\nnext-line"
  const read = spyOn(keychain, "readMacosCredential").mockImplementation(async item => item.service === service
    ? { ok: true, value: Buffer.from(syntheticCredential) }
    : { ok: false, kind: "incompatible-owner" })
  const logs = newAuthLogs()
  try {
    const proxy = await startProxyServer({ ...listenerConfig, profiles: [
      { id: "diagnostic-primary", claudeConfigDir },
      { id: secondProfileId, claudeConfigDir },
      { id: "diagnostic-unrelated", claudeConfigDir: join(root, "unrelated") },
    ] })
    try {
      const store = createPlatformCredentialStore({ claudeConfigDir })
      await createPlatformCredentialStore().read()
      for (let i = 0; i < 3; i++) await store.read()

      const [warning, duplicate] = logs()
      if (!warning) throw new Error("Expected an auth warning for the affected profiles")
      expect(duplicate).toBeUndefined()
      expect(warning.level).toBe("warn")
      expect(warning.message).toContain('"diagnostic-primary"')
      expect(warning.message).toContain(JSON.stringify(secondProfileId))
      expect(warning.message).toMatch(/\bread\b.*\binvalid-credentials\b/)
      expect(warning.message).not.toMatch(/diagnostic-unrelated|logged out|\n/)
      for (const privateValue of [claudeConfigDir, service, syntheticCredential]) {
        expect(warning.message).not.toContain(privateValue)
      }
    } finally {
      await proxy.close()
    }
  } finally {
    read.mockRestore()
  }
})

test("a bare Keychain warning names credentialless API and setup-token profiles, not profiles with overrides", async () => {
  const key = createPlatformCredentialStore().refreshKey
  if (!key) throw new Error("Expected the bare macOS credential store to have a key")
  const subscribe = spyOn(tokens, "onMacosCredentialAccessFailure").mockReturnValue(() => undefined)
  const logs = newAuthLogs()
  try {
    const proxy = await startProxyServer({ ...listenerConfig, profiles: [
      { id: "api-fallback", type: "api" },
      { id: "token-fallback", type: "oauth-token" },
      { id: "api-explicit", type: "api", apiKey: "fixture-key" },
      { id: "url-explicit", type: "api", baseUrl: "https://example.invalid" },
      { id: "token-explicit", type: "oauth-token", oauthToken: "fixture-token" },
      { id: "named", claudeConfigDir: join(root, "named") },
    ] })
    try {
      const report = subscribe.mock.calls[0]?.[0]
      if (!report) throw new Error("Expected a credential diagnostics subscription")
      report({ key, operation: "read", reason: "incompatible-owner" })

      const [warning, duplicate] = logs()
      if (!warning) throw new Error("Expected a bare Keychain warning for the fallback profiles")
      expect(duplicate).toBeUndefined()
      expect(warning.level).toBe("warn")
      expect(warning.message.match(/"[^"\n]+"/g)?.sort()).toEqual(['"api-fallback"', '"token-fallback"'])
      expect(warning.message).toMatch(/\bread\b.*\bincompatible-owner\b/)
    } finally {
      await proxy.close()
    }
  } finally {
    subscribe.mockRestore()
  }
})

test("a credential failure after close does not enter auth diagnostics", async () => {
  const claudeConfigDir = join(root, "closed-profile")
  const read = spyOn(keychain, "readMacosCredential").mockResolvedValue({ ok: false, kind: "incompatible-owner" })
  try {
    const proxy = await startProxyServer({ ...listenerConfig, profiles: [{ id: "closed-profile", claudeConfigDir }] })
    await proxy.close()
    const logs = newAuthLogs()

    await createPlatformCredentialStore({ claudeConfigDir }).read()

    expect(logs()).toEqual([])
  } finally {
    read.mockRestore()
  }
})

test("a failed listener startup does not retain credential diagnostics", async () => {
  const claudeConfigDir = join(root, "unbound-profile")
  const read = spyOn(keychain, "readMacosCredential").mockResolvedValue({ ok: false, kind: "incompatible-owner" })
  const bindError = new Error("Synthetic listener startup failure")
  const serve = spyOn(nodeServer, "serve").mockImplementation(() => { throw bindError })
  try {
    await expect(startProxyServer({ ...listenerConfig, profiles: [{ id: "unbound-profile", claudeConfigDir }] }))
      .rejects.toBe(bindError)
    const logs = newAuthLogs()

    await createPlatformCredentialStore({ claudeConfigDir }).read()

    expect(logs()).toEqual([])
  } finally {
    serve.mockRestore()
    read.mockRestore()
  }
})
