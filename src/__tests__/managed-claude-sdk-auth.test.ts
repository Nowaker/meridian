import { afterEach, beforeEach, expect, setSystemTime, test, spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { query } from "@anthropic-ai/claude-agent-sdk"
import { assistantMessage, makeRequest, resolveMockSdkSessionId, streamEvent } from "./helpers"
import { installSdkMock } from "./sdkMock"
import { createOwnedCredentialStore } from "./modelsMock"
import type { ProfileConfig } from "../proxy/profiles"
import { managedClaudeSdkChild } from "./managedClaudeSdkChild"
import { updateAdapterFeatures } from "../proxy/sdkFeatures"

const tokens = await import("../proxy/tokenRefresh")
const { noteAuthLogin, noteRefreshRejected, settleAuthLifecycleWrites } = await import("../proxy/authLifecycle")
const { createProxyServer } = await import("../proxy/server")
const { setSessionStoreDir } = await import("../proxy/sessionStore")
const launches: string[] = []
const initial = "synthetic-first-access"
const renewed = "synthetic-renewed-access"
let rejectRenewed = false
let rejectInitial = true
let emitKeepaliveUsage = false
let exposureBefore401: "text" | "tool" | undefined
let toolEffects: number
let expectInjectedRoot = false
const suppliedSetup = "synthetic-supplied-setup"
const suppliedKey = "synthetic-supplied-api-key"
const childProbe = managedClaudeSdkChild({ api: suppliedKey, setup: suppliedSetup, first: initial, renewed })

installSdkMock(() => ({
  query: (params: Parameters<typeof query>[0]) => (async function* () {
    const options = params.options
    const spawn = options?.spawnClaudeCodeProcess
    if (!spawn || !options) throw new Error("SDK gate fixture has no process")
    if (expectInjectedRoot && !options.env?.CLAUDE_CONFIG_DIR?.startsWith(join(root, "injected-claude"))) {
      throw new Error("Injected request reused the local profile's config root")
    }
    const child = spawn({ command: process.execPath, args: ["-e", childProbe], env: options.env ?? {},
      signal: options.abortController?.signal ?? new AbortController().signal })
    let outcome = ""
    for await (const phase of child.stdout) outcome += String(phase)
    launches.push(outcome)
    const sessionId = resolveMockSdkSessionId(options, "managed-sdk-fixture")
    if ((outcome === "first" && rejectInitial) || (outcome === "renewed" && rejectRenewed)) {
      if (exposureBefore401 === "text") {
        const assistant = assistantMessage([{ type: "text", text: "before-refusal" }])
        yield { ...streamEvent({ type: "message_start", message: { ...assistant.message, content: [] } }), session_id: sessionId }
        yield { ...streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }), session_id: sessionId }
        yield { ...streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "before-refusal" } }), session_id: sessionId }
        yield { ...assistant, session_id: sessionId }
      }
      if (exposureBefore401 === "tool") {
        const signal = options.abortController?.signal ?? new AbortController().signal
        for (const { hooks } of options.hooks?.PreToolUse ?? []) {
          for (const hook of hooks) await hook({ hook_event_name: "PreToolUse", session_id: sessionId, transcript_path: "", cwd: profile,
            tool_name: "Write", tool_use_id: "synthetic-tool", tool_input: {} }, "synthetic-tool", { signal })
        }
        toolEffects++
      }
      yield { ...assistantMessage([{ type: "text", text: "HTTP 401 Unauthorized" }]), error: "authentication_failed" }
      throw new Error("HTTP 401 Unauthorized: OAuth access token has expired")
    }
    const assistant = assistantMessage([{ type: "text", text: "fixture-ok" }])
    if (emitKeepaliveUsage) {
      const usage = { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 0,
        cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 0 },
      }
      yield { ...streamEvent({ type: "message_start", message: { ...assistant.message, content: [], usage } }), session_id: sessionId }
      yield { ...assistant, message: { ...assistant.message, usage }, session_id: sessionId }
      yield { type: "result", subtype: "success", result: "fixture-ok", session_id: sessionId, usage }
      return
    }
    yield { ...assistant, session_id: sessionId }
  })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "fixture", instance: {} }),
  tool: () => ({}),
}), "managed-claude-sdk-auth.test.ts")

let root: string
let profile: string
let proxy: ReturnType<typeof createProxyServer>
let requests: number
let configured: ProfileConfig[]
let defaultUsable: boolean
const environment = ["MERIDIAN_CONFIG_DIR", "MERIDIAN_SESSION_STORE_DIR", "MERIDIAN_TEST_DISABLE_SDK_PROCESS_GATE", "MERIDIAN_CREDENTIALS_READONLY", "MERIDIAN_CLAUDE_SDK_ACCESS_ONLY", "MERIDIAN_CACHE_KEEPALIVE", "CLAUDE_CODE_OAUTH_TOKEN", "MERIDIAN_PASSTHROUGH", "CLAUDE_SECURESTORAGE_CONFIG_DIR"] as const
let saved: ReadonlyArray<string | undefined>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "meridian-managed-sdk-test-"))
  profile = join(root, "profile")
  mkdirSync(profile)
  saved = environment.map(key => process.env[key])
  process.env.MERIDIAN_CONFIG_DIR = root
  process.env.MERIDIAN_SESSION_STORE_DIR = join(root, "sessions")
  setSessionStoreDir(process.env.MERIDIAN_SESSION_STORE_DIR)
  delete process.env.MERIDIAN_TEST_DISABLE_SDK_PROCESS_GATE
  delete process.env.MERIDIAN_CREDENTIALS_READONLY
  delete process.env.MERIDIAN_CLAUDE_SDK_ACCESS_ONLY
  delete process.env.MERIDIAN_CACHE_KEEPALIVE
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN
  delete process.env.MERIDIAN_PASSTHROUGH
  delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR
  tokens.setCredentialStorePlatformForTests("linux")
  spyOn(tokens, "createPlatformCredentialStore").mockImplementation(opts =>
    opts?.claudeConfigDir === profile || (defaultUsable && opts?.claudeConfigDir === undefined)
      ? createOwnedCredentialStore(root, profile) : {
      read: async () => null,
      write: async () => false,
    })
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input))
    if (url.pathname !== "/v1/oauth/token") throw new Error("Unexpected managed SDK fixture request")
    requests++
    return Response.json({ access_token: renewed, expires_in: 3_600 })
  }, { preconnect: globalThis.fetch.preconnect }))
  launches.length = 0
  rejectRenewed = false
  rejectInitial = true
  emitKeepaliveUsage = false
  exposureBefore401 = undefined
  toolEffects = 0
  expectInjectedRoot = false
  requests = 0
  defaultUsable = false
  configured = [{ id: "fixture-profile", type: "claude-max", claudeConfigDir: profile }]
  proxy = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles: configured })
})

afterEach(async () => {
  await proxy.closeBackend?.()
  await settleAuthLifecycleWrites()
  setSystemTime()
  setSessionStoreDir(null)
  spyOn(globalThis, "fetch").mockRestore()
  spyOn(tokens, "createPlatformCredentialStore").mockRestore()
  tokens.setCredentialStorePlatformForTests(null)
  environment.forEach((key, i) => {
    const value = saved[i]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
  rmSync(root, { recursive: true, force: true })
})

function setUpProfile(enabled?: boolean): void {
  if (enabled !== undefined) writeFileSync(join(root, "settings.json"), JSON.stringify({ claudeSdkAccessOnly: enabled }))
  writeCredential(initial)
}

function writeCredential(accessToken: string): void {
  writeFileSync(join(profile, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
    accessToken, refreshToken: "synthetic-fixture-grant", expiresAt: Date.now() + 3_600_000,
    scopes: ["user:inference"], subscriptionType: "max", rateLimitTier: "standard", planCheckedAt: Date.now(),
  } }))
}

async function request(stream = false): Promise<{ readonly status: number; readonly text: string }> {
  const response = await proxy.app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", "x-meridian-profile": "fixture-profile", ...(expectInjectedRoot ? { "x-meridian-agent": "opencode" } : {}) },
    body: JSON.stringify(makeRequest({ stream })),
  }))
  return { status: response.status, text: await response.text() }
}

test("unconfigured custody leaves a managed SDK child on its native auth path", async () => {
  setUpProfile()
  const response = await request()
  expect(response.status).toBe(200)
  expect(launches).toEqual(["native"])
  expect(requests).toBe(0)
})

test.each([false, true])("a 401 renews the grant in Meridian and launches once with the replacement (stream=%s)", async stream => {
  setUpProfile(true)
  const response = await request(stream)
  expect(response.status).toBe(200)
  expect(response.text.includes("fixture-ok")).toBe(true)
  expect(launches).toEqual(["first", "renewed"])
  expect(requests).toBe(1)
})

test("a second 401 does not renew or launch a third time", async () => {
  setUpProfile(true)
  rejectRenewed = true
  const response = await request()
  expect(response.status).toBe(401)
  expect(launches).toEqual(["first", "renewed"])
  expect(requests).toBe(1)
})

async function pushInjected(accessToken: string, expiresAt: number): Promise<Response> {
  return proxy.app.fetch(new Request("http://localhost/profiles/injected-tokens", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), source: "synthetic-master", chatgpt: [],
      claude: [{ id: "fixture-profile", accessToken, expiresAt }] }),
  }), { incoming: { socket: { remoteAddress: "127.0.0.1" } } })
}

test.each([false, true])("injected Claude access stays isolated; 401 disables it until the next push without renewal (stream=%s)", async stream => {
  expectInjectedRoot = true
  updateAdapterFeatures("opencode", { sharedMemory: true })
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  const health = await proxy.app.fetch(new Request("http://localhost/health"))
  expect(health.status).toBe(200)
  expect(await health.json()).toMatchObject({ status: "healthy", auth: { loggedIn: true, loginState: "needs_login", credentialSource: "injected" } })
  const rejected = await request(stream)
  expect(rejected.text.includes(initial)).toBe(false)
  expect((await request()).status).toBe(401)
  expect(launches).toEqual(["first"])
  expect((await pushInjected(renewed, Date.now() + 60_000)).status).toBe(200)
  expect((await request()).status).toBe(200)
  expect(launches).toEqual(["first", "renewed"])
  expect(requests).toBe(0)
})

test("an injected token is refused before SDK dispatch after its expiry", async () => {
  const expiry = Date.now() + 60_000
  expect((await pushInjected(initial, expiry)).status).toBe(200)
  setSystemTime(new Date(expiry + 1))
  expect((await request()).status).toBe(401)
  expect(launches).toEqual([])
  expect(requests).toBe(0)
})

test("a logged-out Claude grant yields to an injected bearer until a fresh local login is observed", async () => {
  const now = Date.now()
  const staleGrant = "synthetic-refused-grant"
  const ownGrant = "synthetic-replacement-grant"
  const file = join(profile, ".credentials.json")
  const storeKey = createOwnedCredentialStore(root, profile).refreshKey
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: initial, refreshToken: staleGrant, expiresAt: now - 1 } }))
  await noteAuthLogin(storeKey, { at: now - 120_000, refreshToken: staleGrant })
  await noteRefreshRejected(storeKey, { at: now - 60_000, refreshToken: staleGrant })
  writeFileSync(join(root, "settings.json"), JSON.stringify({ claudeSdkAccessOnly: true }))

  const pushed = await pushInjected(renewed, now + 3_600_000)
  expect(pushed.status).toBe(200)
  expect(await pushed.json()).toEqual({ accepted: { claude: ["fixture-profile"], chatgpt: [] }, ignored: [] })
  expectInjectedRoot = true
  expect((await request()).status).toBe(200)
  expect(launches).toEqual(["renewed"])
  const list = await proxy.app.fetch(new Request("http://localhost/profiles/list"))
  expect(await list.json()).toMatchObject({ profiles: [{ id: "fixture-profile", isActive: true, credentialSource: "injected", loginState: "needs_login", loggedIn: false }] })
  const health = await proxy.app.fetch(new Request("http://localhost/health"))
  expect(health.status).toBe(200)
  expect(await health.json()).toMatchObject({ auth: { loggedIn: true, credentialSource: "injected", loginState: "needs_login" } })

  rejectInitial = false
  expectInjectedRoot = false
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: initial, refreshToken: ownGrant, expiresAt: now + 3_600_000 } }))
  expect((await request()).status).toBe(200)
  expect(launches).toEqual(["renewed", "first"])
  const retryPush = await pushInjected(renewed, now + 3_600_000)
  expect(await retryPush.json()).toEqual({ accepted: { claude: [], chatgpt: [] }, ignored: [{ id: "fixture-profile", reason: "own_credential" }] })
  expect(requests).toBe(0)
})

test("a refused Claude refresh grant keeps precedence while its local access token still works", async () => {
  const now = Date.now()
  const grant = "synthetic-refused-but-still-serving-grant"
  const key = createOwnedCredentialStore(root, profile).refreshKey
  writeFileSync(join(profile, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
    accessToken: initial, refreshToken: grant, expiresAt: now + 3_600_000,
  } }))
  await noteAuthLogin(key, { at: now - 120_000, refreshToken: grant })
  await noteRefreshRejected(key, { at: now - 60_000, refreshToken: grant })

  const push = await pushInjected(renewed, now + 3_600_000)
  expect(await push.json()).toEqual({ accepted: { claude: [], chatgpt: [] }, ignored: [{ id: "fixture-profile", reason: "own_credential" }] })
  expect(requests).toBe(0)
})

test.each(["", null])("a Claude refresh grant does not block a push without a readable access credential (%p)", async accessToken => {
  const now = Date.now()
  writeFileSync(join(profile, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
    accessToken, refreshToken: "synthetic-grant-without-access", expiresAt: now + 3_600_000,
  } }))
  const push = await pushInjected(renewed, now + 3_600_000)
  expect(await push.json()).toEqual({ accepted: { claude: ["fixture-profile"], chatgpt: [] }, ignored: [] })
  expect(requests).toBe(0)
})

test("an unreadable managed credential never launches and returns a retryable non-auth error", async () => {
  writeFileSync(join(root, "settings.json"), JSON.stringify({ claudeSdkAccessOnly: true }))
  const response = await request()
  expect(response.status).toBe(503)
  expect(response.text.includes("overloaded_error")).toBe(true)
  expect(launches).toEqual([])
  expect(requests).toBe(0)
})

async function registerKeepalive(): Promise<void> {
  rejectInitial = false
  emitKeepaliveUsage = true
  process.env.MERIDIAN_CACHE_KEEPALIVE = "client"
  const response = await proxy.app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-meridian-profile": configured[0]?.id ?? "default", "x-opencode-session": "fixture-access-keepalive" },
    body: JSON.stringify(makeRequest({ stream: false, tools: [{ name: "read", input_schema: { type: "object" } }] })),
  }))
  expect(response.status).toBe(200)
  await response.text()
}

async function requestBeat(): Promise<Response> {
  setSystemTime(new Date(Date.now() + 50 * 60_000))
  return proxy.app.fetch(new Request("http://localhost/v1/sessions/fixture-access-keepalive/cache-beat", { method: "POST" }))
}

test("a saved keepalive launches with the profile's current access token, not the original turn's token", async () => {
  setUpProfile(true)
  await registerKeepalive()
  expect(launches).toEqual(["first"])
  writeCredential(renewed)
  const beat = await requestBeat()
  expect(beat.status).toBe(200)
  expect(await beat.json()).toMatchObject({ outcome: "reached" })
  expect(launches).toEqual(["first", "renewed"])
  expect(requests).toBe(0)
})

test.each(["api", "setup"] as const)("opt-in preserves %s auth and does not track a keepalive", async mode => {
  setUpProfile(true)
  configured[0] = mode === "api"
    ? { id: "fixture-profile", type: "api", apiKey: suppliedKey }
    : { id: "fixture-profile", type: "oauth-token", oauthToken: suppliedSetup }
  await registerKeepalive()
  expect(await (await requestBeat()).json()).toMatchObject({ outcome: "untracked" })
  expect(launches).toEqual([mode])
  expect(requests).toBe(0)
})

test("opt-in preserves a setup token supplied in the environment over a stored subscription", async () => {
  setUpProfile(true)
  process.env.CLAUDE_CODE_OAUTH_TOKEN = suppliedSetup
  expect((await request()).status).toBe(200)
  expect(launches).toEqual(["setup"])
  expect(requests).toBe(0)
})

test.each(["fixture-profile", "default"])("a saved keepalive cannot launch from a removed subscription named %s", async id => {
  setUpProfile(true)
  configured[0] = { id, type: "claude-max", claudeConfigDir: profile }
  await registerKeepalive()
  configured.length = 0
  defaultUsable = true
  const beat = await requestBeat()
  expect(beat.status).toBe(200)
  expect(await beat.json()).toMatchObject({ outcome: "retry" })
  expect(launches).toEqual(["first"])
  expect(requests).toBe(0)
})

test.each([
  { stream: false, exposure: "text" }, { stream: true, exposure: "text" },
  { stream: false, exposure: "tool" }, { stream: true, exposure: "tool" },
] as const)("does not renew or relaunch after $exposure exposure (stream=$stream)", async ({ stream, exposure }) => {
  setUpProfile(true)
  process.env.MERIDIAN_PASSTHROUGH = "0"
  exposureBefore401 = exposure
  const response = await request(stream)
  if (stream && exposure === "text") expect(response.text.includes("before-refusal")).toBe(true)
  expect(launches).toEqual(["first"])
  expect(toolEffects).toBe(exposure === "tool" ? 1 : 0)
  expect(requests).toBe(0)
})
