/** Run by live-state-guard.test.ts, as a bare `bun test` with no preload, against a throwaway home directory. */
import { expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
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
const { startAuthStatusProcess } = await import("../../proxy/authStatusProcess")
const { getClaudeAuthStatusAsync } = await import("../../proxy/models")
const { profileList, profileLogin } = await import("../../proxy/profileCli")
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
/** The guard and the plugin also judge by the running file, so this names one. */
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

const named: ReadonlyArray<readonly [name: string, live: string, use: () => unknown]> = [
  ["MERIDIAN_SESSION_DIR", join(homedir(), ".cache", "meridian"), () => clearSessionCache()],
  ["MERIDIAN_CONFIG_DIR", join(homedir(), ".config", "meridian"), () => setSetting("telemetryPersist", true)],
  ["MERIDIAN_CONFIG_DIR", join(homedir(), ".config", "meridian"), () => ensurePriorityAttestationKey()],
]

test.each(named)("naming the live directory in %s is refused as well", async (name, live, use) => {
  process.env[name] = live
  try {
    const error = await Promise.resolve().then(use).then(() => undefined, (thrown: unknown) => thrown)
    expect(String((error as Error | undefined)?.message)).toMatch(REFUSED)
  } finally {
    delete process.env[name]
  }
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

/**
 * Stands in for the installed Claude Code: like it, outside the temporary
 * directory. A real one renews the stored login behind the Meridian that owns it.
 */
const installed = join(homedir(), "installed-claude")
const ran = join(homedir(), "claude-ran")

async function withInstalledClaude(use: () => unknown, env: Record<string, string> = {}): Promise<{ readonly ran: string; readonly said: string }> {
  writeFileSync(installed, `#!/bin/sh\necho "$1 $2" >> ${JSON.stringify(ran)}\necho '{"loggedIn":true}'\n`)
  chmodSync(installed, 0o755)
  writeFileSync(join(isolated, "profiles.json"), JSON.stringify([{ id: "live", claudeConfigDir: join(homedir(), ".claude") }]))
  const set: Record<string, string> = { MERIDIAN_CONFIG_DIR: isolated, MERIDIAN_SESSION_DIR: isolated, MERIDIAN_CLAUDE_PATH: installed,
    MERIDIAN_DESIGN_TOKEN_PATH: join(isolated, "design-token.json"), MERIDIAN_CODEX_POOL_PATH: join(isolated, "codex-pool.json"),
    MERIDIAN_UPDATE_CHECK_PATH: join(isolated, "update-check.json"), MERIDIAN_PLUGIN_UPDATE_CHECK_PATH: join(isolated, "plugin-update-check.json"), ...env }
  const before = { ...process.env }
  Object.assign(process.env, set)
  try {
    const said = await Promise.resolve().then(use).then(String, String)
    return { ran: existsSync(ran) ? readFileSync(ran, "utf8") : "", said }
  } finally {
    for (const key of Object.keys(set)) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
    for (const path of [installed, ran]) rmSync(path, { force: true })
  }
}

async function claudeTurn(): Promise<string> {
  const { app } = createProxyServer({ port: 0, silent: true })
  const response = await app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
  }))
  return response.text()
}

const launches: ReadonlyArray<readonly [what: string, use: () => unknown, env: Record<string, string>]> = [
  ["a login check", () => startAuthStatusProcess(installed, { timeoutMs: 5000 }).result, {}],
  ["the server's login check", () => getClaudeAuthStatusAsync(), {}],
  ["`meridian profile list`", () => profileList(), {}],
  ["`meridian profile login`", () => profileLogin("live"), {}],
  ["a turn", claudeTurn, {}],
  ["a turn without the process gate", claudeTurn, { MERIDIAN_TEST_DISABLE_SDK_PROCESS_GATE: "1" }],
  // Its .claude would be scratch, but the login could still be the default Keychain item.
  ["a turn in a scratch home without CLAUDE_CONFIG_DIR", claudeTurn, { HOME: isolated }],
]

test.each(launches)("%s does not start the installed Claude on a live login", async (what, use, env) => {
  const result = await withInstalledClaude(use, env)
  expect(result.ran).toBe("")
  // The server reports a failed check in its log only.
  if (what !== "the server's login check") expect(result.said).toContain("A test process must not use the real Claude")
}, 30_000)

test("a turn may start the installed Claude in a scratch config directory", async () => {
  const result = await withInstalledClaude(claudeTurn, { CLAUDE_CONFIG_DIR: isolated })
  expect(result.ran).not.toBe("")
  expect(result.said).not.toContain("A test process must not use")
}, 30_000)
