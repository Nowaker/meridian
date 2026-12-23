/** Run by live-state-guard.test.ts, as a bare `bun test` with no preload, against a throwaway home directory. */
import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Loading the server already reads the settings, so load it isolated and take the isolation away afterwards.
const isolated = mkdtempSync(join(tmpdir(), "live-state-probe-"))
process.env.MERIDIAN_CONFIG_DIR = isolated
process.env.MERIDIAN_SESSION_DIR = isolated
const { configPath } = await import("../../configDir")
const { resolveTelemetryConfig } = await import("../../telemetry")
const { installPiExtension } = await import("../../proxy/piSetup")
const { readMacosCredential, writeMacosCredential } = await import("../../proxy/macosCredentialCommand")
const { inspectMacosCredential } = await import("../../proxy/macosCredentialInspection")
const { priorityAttestationKeyPath, ensurePriorityAttestationKey } = await import("../../proxy/priorityAttestation")
const { checkPluginPackages } = await import("../../proxy/pluginUpdateCheck")
const { checkForUpdate } = await import("../../proxy/updateCheck")
const { codexPoolPath } = await import("../../proxy/codex/pool")
const { createFileDesignTokenStore } = await import("../../proxy/design")
const { clearSessionCache, createProxyServer } = await import("../../proxy/server")
const { getSessionStoreDir, storeSharedSession } = await import("../../proxy/sessionStore")
const { runSetup } = await import("../../proxy/setup")
const { createPlatformCredentialStore, setCredentialStorePlatformForTests } = await import("../../proxy/tokenRefresh")
const { setSetting } = await import("../../settings")
const { meridianConfigDirectory } = await import("../../../plugin/priority-attestation")
delete process.env.MERIDIAN_CONFIG_DIR
delete process.env.MERIDIAN_SESSION_DIR

const REFUSED = /^A test process must not use /
/** The plugin judges by the running file, so this names one. */
process.argv[1] = "live-state-probe.test.ts"
const login = { claudeAiOauth: { accessToken: "synthetic", refreshToken: "synthetic", expiresAt: 1 } }

/** Off by default, so its cache path is only reached with the setting on. */
async function enabledUpdateCheck(): Promise<unknown> {
  process.env.MERIDIAN_CONFIG_DIR = isolated
  try {
    setSetting("checkForUpdates", true)
    return await checkForUpdate({ fetchLatest: async () => "9.9.9" })
  } finally {
    delete process.env.MERIDIAN_CONFIG_DIR
  }
}

const uses: ReadonlyArray<readonly [what: string, use: () => unknown, isolation: string]> = [
  ["clearing the session cache", () => clearSessionCache(), "MERIDIAN_SESSION_DIR"],
  ["the session store directory", () => getSessionStoreDir(), "MERIDIAN_SESSION_DIR"],
  ["storing a session", () => storeSharedSession("key", "sdk"), "MERIDIAN_SESSION_DIR"],
  ["starting a proxy", () => createProxyServer({ port: 0, silent: true }), "scratch"],
  ["the config directory", () => configPath("profiles.json"), "MERIDIAN_CONFIG_DIR"],
  ["saving a setting", () => setSetting("telemetryPersist", true), "MERIDIAN_CONFIG_DIR"],
  ["the telemetry database", () => resolveTelemetryConfig(), "MERIDIAN_CONFIG_DIR"],
  ["the routing key", () => priorityAttestationKeyPath(), "MERIDIAN_CONFIG_DIR"],
  ["creating the routing key", () => ensurePriorityAttestationKey(), "MERIDIAN_CONFIG_DIR"],
  ["the plugin's config directory", () => meridianConfigDirectory(), "MERIDIAN_CONFIG_DIR"],
  ["the design token", () => createFileDesignTokenStore(), "MERIDIAN_DESIGN_TOKEN_PATH"],
  ["the ChatGPT account pool", () => codexPoolPath(), "MERIDIAN_CODEX_POOL_PATH"],
  ["the update check", enabledUpdateCheck, "MERIDIAN_UPDATE_CHECK_PATH"],
  ["the plugin update check", () => checkPluginPackages(["a"], { fetchLatest: async () => "9.9.9" }), "MERIDIAN_PLUGIN_UPDATE_CHECK_PATH"],
  ["OpenCode's configuration", () => runSetup("/synthetic/plugin.ts"), "scratch config path"],
  ["Pi's extensions", () => installPiExtension(`${import.meta.dir}/../../../plugin`), "scratch agent directory"],
]

test.each(uses)("%s is refused and names its isolation", async (_what, use, isolation) => {
  const error = await Promise.resolve().then(use).then(() => undefined, (thrown: unknown) => thrown)
  expect(String((error as Error | undefined)?.message)).toMatch(REFUSED)
  expect(String((error as Error).message)).toContain(isolation)
})

test("the default login file is neither read nor written", async () => {
  setCredentialStorePlatformForTests("linux")
  const store = createPlatformCredentialStore()
  expect(await store.read()).toBeNull()
  await expect(store.write(login)).rejects.toThrow(REFUSED)
})

test.skipIf(process.platform !== "darwin")("the login Keychain is neither inspected nor read nor written", async () => {
  // Names no real item: before the guard, these commands did run.
  const item = { service: "meridian-live-state-probe", account: "nobody" }
  await expect(inspectMacosCredential(item)).rejects.toThrow(REFUSED)
  const inspect = async () => "apple-tool" as const
  await expect(readMacosCredential(item, { inspect })).rejects.toThrow(REFUSED)
  // Inspected for real, so an unguarded write stops at "absent" with no value to store.
  await expect(writeMacosCredential(item, Buffer.alloc(0), { inspect: inspectMacosCredential })).resolves.toMatchObject({ ok: false, kind: "precheck-failed" })
})
