import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { query } from "@anthropic-ai/claude-agent-sdk"
import { assistantMessage, makeRequest, resolveMockSdkSessionId } from "./helpers"
import { installSdkMock } from "./sdkMock"
import { createOwnedCredentialStore } from "./modelsMock"
import { managedClaudeSdkChild } from "./managedClaudeSdkChild"
import type { ProfileConfig } from "../proxy/profiles"
import * as keychain from "../proxy/macosCredentialCommand"
import { ensureTokenRouteSecret, TOKEN_ROUTE_SECRET_HEADER } from "../proxy/tokenRouteSecret"

// The 2026-12-22 07:43Z outage on mini, rebuilt with both sides of the token
// push: a master (pusher) and a read-only standby (receiver), both running
// claudeSdkAccessOnly on the macOS Keychain store. A Keychain precheck that
// fails under load must not take the master's routing down, shrink its
// export, or starve the standby.

const tokens = await import("../proxy/tokenRefresh")
const { createProxyServer } = await import("../proxy/server")
const { setSessionStoreDir } = await import("../proxy/sessionStore")

const ACCESS = { a: "synthetic-access-a", b: "synthetic-access-b" } as const
const childProbe = managedClaudeSdkChild({ api: "synthetic-unused-api", setup: "synthetic-unused-setup", first: ACCESS.a, renewed: ACCESS.b })
const launches: string[] = []

installSdkMock(() => ({
  query: (params: Parameters<typeof query>[0]) => (async function* () {
    const options = params.options
    const spawn = options?.spawnClaudeCodeProcess
    if (!spawn || !options) throw new Error("SDK gate fixture has no process")
    const child = spawn({ command: process.execPath, args: ["-e", childProbe], env: options.env ?? {},
      signal: options.abortController?.signal ?? new AbortController().signal })
    let outcome = ""
    for await (const phase of child.stdout) outcome += String(phase)
    launches.push(outcome === "first" ? "a" : outcome === "renewed" ? "b" : outcome)
    const sessionId = resolveMockSdkSessionId(options, "access-only-rig")
    yield { type: "system", subtype: "init", session_id: sessionId }
    yield { ...assistantMessage([{ type: "text", text: "rig-ok" }]), session_id: sessionId }
  })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "rig", instance: {} }),
  tool: () => ({}),
}), "access-only-token-push-rig.test.ts")

type Side = { readonly root: string; readonly readOnly: boolean; readonly proxy: ReturnType<typeof createProxyServer> }
const environment = ["MERIDIAN_CONFIG_DIR", "MERIDIAN_SESSION_STORE_DIR", "MERIDIAN_CREDENTIALS_READONLY", "MERIDIAN_CLAUDE_SDK_ACCESS_ONLY",
  "MERIDIAN_CLAUDE_ACCESS_REFRESH_HELPER", "MERIDIAN_ROUTING", "MERIDIAN_PROFILE_ORDER", "MERIDIAN_TEST_DISABLE_SDK_PROCESS_GATE",
  "MERIDIAN_CACHE_KEEPALIVE", "MERIDIAN_PASSTHROUGH", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"] as const
let saved: ReadonlyArray<string | undefined>
let base: string
let keychainItems: Map<string, Buffer>
let failing: Set<string>
let pusher: Side
let receiver: Side

function profiles(root: string): ProfileConfig[] {
  return (["a", "b"] as const).map(id => {
    mkdirSync(join(root, id), { recursive: true })
    return { id, type: "claude-max", claudeConfigDir: join(root, id) }
  })
}

function service(side: Side, id: "a" | "b"): string {
  return tokens.configDirToKeychainService(join(side.root, id))
}

/** Runs `work` as the given instance: its config root and its credential mode. */
async function as<T>(side: Side, work: () => Promise<T>): Promise<T> {
  process.env.MERIDIAN_CONFIG_DIR = side.root
  if (side.readOnly) process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
  else delete process.env.MERIDIAN_CREDENTIALS_READONLY
  return work()
}

function side(name: string, readOnly: boolean): Side {
  const root = join(base, name)
  mkdirSync(root, { recursive: true })
  process.env.MERIDIAN_CONFIG_DIR = root
  return { root, readOnly, proxy: createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles: profiles(root) }) }
}

const loopback = { incoming: { socket: { remoteAddress: "127.0.0.1" } } }

function work(at: Side): Promise<{ readonly status: number; readonly text: string }> {
  return as(at, async () => {
    const response = await at.proxy.app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(makeRequest({ stream: false })),
    }))
    return { status: response.status, text: await response.text() }
  })
}

/** One cycle of the master's push job: export on the pusher, import on the receiver. */
async function push(): Promise<{ readonly exported: readonly string[]; readonly accepted: unknown }> {
  const exported = await as(pusher, async () => {
    const response = await pusher.proxy.app.fetch(new Request("http://127.0.0.1/profiles/access-tokens", {
      headers: { host: "127.0.0.1", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() },
    }), loopback)
    expect(response.status).toBe(200)
    return await response.json() as { claude: { id: string }[]; chatgpt: unknown[] }
  })
  const accepted = await as(receiver, async () => {
    const response = await receiver.proxy.app.fetch(new Request("http://127.0.0.1/profiles/injected-tokens", {
      method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() },
      body: JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), source: "rig-pusher", claude: exported.claude, chatgpt: [] }),
    }), loopback)
    expect(response.status).toBe(200)
    return await response.json()
  })
  return { exported: exported.claude.map(entry => entry.id).sort(), accepted }
}

beforeEach(() => {
  saved = environment.map(key => process.env[key])
  for (const key of environment) delete process.env[key]
  base = mkdtempSync(join(tmpdir(), "meridian-access-only-rig-"))
  process.env.MERIDIAN_SESSION_STORE_DIR = join(base, "sessions")
  setSessionStoreDir(process.env.MERIDIAN_SESSION_STORE_DIR)
  process.env.MERIDIAN_CLAUDE_SDK_ACCESS_ONLY = "1"
  process.env.MERIDIAN_ROUTING = "priority"
  process.env.MERIDIAN_PROFILE_ORDER = "a,b"
  tokens.setCredentialStorePlatformForTests("darwin")
  // Real per-profile stores (here the macOS Keychain store over the faked
  // `security` command), not the SDK mock's empty one.
  spyOn(tokens, "createPlatformCredentialStore").mockImplementation(options => options?.claudeConfigDir
    ? createOwnedCredentialStore(base, options.claudeConfigDir)
    : { read: async () => null, write: async () => false })
  keychainItems = new Map()
  failing = new Set()
  spyOn(keychain, "readMacosCredential").mockImplementation(async item => {
    if (failing.has(item.service)) return { ok: false, kind: "precheck-failed" }
    const value = keychainItems.get(item.service)
    return value ? { ok: true, value } : { ok: false, kind: "not-found" }
  })
  spyOn(keychain, "writeMacosCredential").mockImplementation(async (item, value) => {
    keychainItems.set(item.service, Buffer.from(value))
    return { ok: true }
  })
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => {
    throw new Error("The rig makes no network request")
  }, { preconnect: globalThis.fetch.preconnect }))
  launches.length = 0

  pusher = side(`pusher-${randomUUID()}`, false)
  receiver = side(`receiver-${randomUUID()}`, true)
  const expiresAt = Date.now() + 4 * 3_600_000
  for (const id of ["a", "b"] as const) {
    keychainItems.set(service(pusher, id), Buffer.from(JSON.stringify({ claudeAiOauth: {
      accessToken: ACCESS[id], refreshToken: `synthetic-grant-${id}`, expiresAt,
      scopes: ["user:inference"], subscriptionType: "max", rateLimitTier: "standard",
    } })))
  }
  // The master's own leftover: an injected set from an earlier role, long expired (mini's Dec 14 file).
  writeFileSync(join(pusher.root, "injected-tokens.json"), JSON.stringify({
    version: 1, generatedAt: "2026-12-14T03:57:46.822Z", generation: randomUUID(), chatgpt: [],
    claude: (["a", "b"] as const).map(id => ({ id, accessToken: `synthetic-stale-${id}`, expiresAt: Date.now() - 8 * 86_400_000 })),
  }) + "\n", { mode: 0o600 })
})

afterEach(async () => {
  for (const at of [pusher, receiver]) await as(at, async () => { await at.proxy.closeBackend?.() })
  setSessionStoreDir(null)
  spyOn(keychain, "readMacosCredential").mockRestore()
  spyOn(keychain, "writeMacosCredential").mockRestore()
  spyOn(tokens, "createPlatformCredentialStore").mockRestore()
  spyOn(globalThis, "fetch").mockRestore()
  tokens.setCredentialStorePlatformForTests(null)
  environment.forEach((key, i) => {
    const value = saved[i]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
  rmSync(base, { recursive: true, force: true })
})

test("a failed Keychain precheck on the access-only master keeps routing, the export and the standby serving", async () => {
  // Healthy: the master serves on its own login and pushes both profiles.
  expect(await work(pusher)).toMatchObject({ status: 200 })
  expect((await push()).exported).toEqual(["a", "b"])
  expect(await work(receiver)).toMatchObject({ status: 200 })
  launches.length = 0

  // Under load every Keychain precheck on the master fails. Any authoritative
  // reader (a renewal, a launch) meets it first and starts the failure backoff.
  for (const id of ["a", "b"] as const) failing.add(service(pusher, id))
  await as(pusher, async () => {
    for (const id of ["a", "b"] as const) {
      expect(await tokens.createPlatformCredentialStore({ claudeConfigDir: join(pusher.root, id) }).readAuthoritative?.()).toBeNull()
    }
  })

  const served = await work(pusher)
  expect(served.text).not.toContain("awaiting_push")
  expect(served.status).toBe(200)
  expect(launches).toEqual(["a"])

  const cycle = await push()
  expect(cycle.exported).toEqual(["a", "b"])
  expect(await work(receiver)).toMatchObject({ status: 200 })
  expect(launches).toEqual(["a", "a"])
})
