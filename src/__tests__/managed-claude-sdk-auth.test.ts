import { afterEach, beforeEach, expect, setSystemTime, test, spyOn } from "bun:test"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { query } from "@anthropic-ai/claude-agent-sdk"
import { assistantMessage, makeRequest, resolveMockSdkSessionId, streamEvent } from "./helpers"
import { installLoggerMock } from "./loggerMock"
import { installSdkMock } from "./sdkMock"
import { createOwnedCredentialStore } from "./modelsMock"
import type { ProfileConfig } from "../proxy/profiles"
import type { CredentialStore } from "../proxy/tokenRefresh"
import { managedClaudeSdkChild } from "./managedClaudeSdkChild"
import { updateAdapterFeatures } from "../proxy/sdkFeatures"
import { ensureTokenRouteSecret, TOKEN_ROUTE_SECRET_HEADER } from "../proxy/tokenRouteSecret"

const sqliteWitness = process.env.SDK_AUTH_SQLITE_WITNESS === "1"
if (sqliteWitness) {
  process.env.MERIDIAN_TELEMETRY_PERSIST = "1"
  process.env.MERIDIAN_TELEMETRY_DB = join(tmpdir(), `sdk-auth-witness-${randomUUID()}.db`)
}
const { diagnosticLog, injectedClaudeRefusalMarker, telemetryStore } = await import("../telemetry")

const tokens = await import("../proxy/tokenRefresh")
const { noteAuthLogin, noteRefreshRejected, settleAuthLifecycleWrites } = await import("../proxy/authLifecycle")
const { createProxyServer } = await import("../proxy/server")
const { setSessionStoreDir } = await import("../proxy/sessionStore")
const { clearOAuthUsageForProfile, fetchOAuthUsage } = await import("../proxy/oauthUsage")
const { clearAccountModels, fetchAccountModels } = await import("../proxy/accountModels")
const { resetCodexUsageCache } = await import("../proxy/codex/service")
const launches: string[] = []
const initial = "synthetic-first-access"
const renewed = "synthetic-renewed-access"
let rejectRenewed = false
let rejectInitial = true
let emitKeepaliveUsage = false
let exposureBefore401: "text" | "tool" | "assistant_only" | "stream_event" | "stream_tool" | undefined
let beforeRefusal: (() => Promise<void>) | undefined
let refusal: { readonly assistant?: string; readonly error: string }
let toolEffects: number
let expectInjectedRoot = false
const suppliedSetup = "synthetic-supplied-setup"
const suppliedKey = "synthetic-supplied-api-key"
const childProbe = managedClaudeSdkChild({ api: suppliedKey, setup: suppliedSetup, first: initial, renewed })
let observeClaudeLog: ((event: string) => void) | undefined
installLoggerMock(() => ({ claudeLog: (event: string) => observeClaudeLog?.(event) }))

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
    yield { type: "system", subtype: "init", session_id: sessionId }
    if ((outcome === "first" && rejectInitial) || (outcome === "renewed" && rejectRenewed)) {
      await beforeRefusal?.()
      if (exposureBefore401 === "text") {
        const assistant = assistantMessage([{ type: "text", text: "before-refusal" }])
        yield { ...streamEvent({ type: "message_start", message: { ...assistant.message, content: [] } }), session_id: sessionId }
        yield { ...streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }), session_id: sessionId }
        yield { ...streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "before-refusal" } }), session_id: sessionId }
        yield { ...assistant, session_id: sessionId }
      }
      if (exposureBefore401 === "assistant_only") {
        yield { ...assistantMessage([{ type: "text", text: "before-refusal" }]), session_id: sessionId }
      }
      if (exposureBefore401 === "stream_event") {
        const assistant = assistantMessage([])
        yield { ...streamEvent({ type: "message_start", message: assistant.message }), session_id: sessionId }
      }
      if (exposureBefore401 === "stream_tool") {
        const block = { type: "tool_use", id: "observed-tool", name: "Write", input: {} }
        const assistant = assistantMessage([])
        yield { ...streamEvent({ type: "message_start", message: assistant.message }), session_id: sessionId }
        yield { ...streamEvent({ type: "content_block_start", index: 0, content_block: block }), session_id: sessionId }
        yield { ...streamEvent({ type: "content_block_stop", index: 0 }), session_id: sessionId }
        yield { ...streamEvent({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 3 } }), session_id: sessionId }
      }
      if (exposureBefore401 === "tool") {
        const signal = options.abortController?.signal ?? new AbortController().signal
        for (const { hooks } of options.hooks?.PreToolUse ?? []) {
          for (const hook of hooks) await hook({ hook_event_name: "PreToolUse", session_id: sessionId, transcript_path: "", cwd: profile,
            tool_name: "Write", tool_use_id: "synthetic-tool", tool_input: {} }, "synthetic-tool", { signal })
        }
        toolEffects++
      }
      if (refusal.assistant !== undefined) {
        yield { ...assistantMessage([{ type: "text", text: refusal.assistant }]), error: "authentication_failed" }
      }
      throw new Error(refusal.error)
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
const environment = ["CLAUDE_CONFIG_DIR", "MERIDIAN_CONFIG_DIR", "MERIDIAN_SESSION_STORE_DIR", "MERIDIAN_TEST_DISABLE_SDK_PROCESS_GATE", "MERIDIAN_CREDENTIALS_READONLY", "MERIDIAN_CLAUDE_SDK_ACCESS_ONLY", "MERIDIAN_CLAUDE_ACCESS_REFRESH_HELPER", "MERIDIAN_CACHE_KEEPALIVE", "CLAUDE_CODE_OAUTH_TOKEN", "MERIDIAN_PASSTHROUGH", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "MERIDIAN_ROUTING", "MERIDIAN_PROFILE_ORDER"] as const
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
  delete process.env.MERIDIAN_CLAUDE_ACCESS_REFRESH_HELPER
  delete process.env.MERIDIAN_CACHE_KEEPALIVE
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN
  delete process.env.MERIDIAN_PASSTHROUGH
  delete process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR
  delete process.env.MERIDIAN_ROUTING
  delete process.env.MERIDIAN_PROFILE_ORDER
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
  beforeRefusal = undefined
  refusal = { assistant: "HTTP 401 Unauthorized", error: "HTTP 401 Unauthorized: OAuth access token has expired" }
  toolEffects = 0
  expectInjectedRoot = false
  requests = 0
  defaultUsable = false
  configured = [{ id: "fixture-profile", type: "claude-max", claudeConfigDir: profile }]
  proxy = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles: configured })
})

afterEach(async () => {
  observeClaudeLog = undefined
  tokens.resetInflightRefresh()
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

async function request(stream = false, pinned = true): Promise<{ readonly status: number; readonly text: string }> {
  const response = await proxy.app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", ...(pinned ? { "x-meridian-profile": "fixture-profile" } : {}), ...(expectInjectedRoot ? { "x-meridian-agent": "opencode" } : {}) },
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

test("the sole managed seat parks on exact terminal OAuth refusal and only the rejected bearer is skipped", async () => {
  setUpProfile(true)
  process.env.MERIDIAN_ROUTING = "priority"
  refusal = { error: "Claude Code returned an error result: Failed to authenticate: OAuth session expired and could not be refreshed" }

  const rejected = await request(false, false)
  expect(rejected.status).toBe(429)
  expect(JSON.parse(rejected.text).error).toMatchObject({ code: "no_routable_account", profiles: [{ id: "fixture-profile", reason: "logged_out" }] })
  expect(JSON.parse(rejected.text).error.route_refusal).toBeUndefined()
  expect((await request(false, false)).status).toBe(429)
  expect(launches).toEqual(["first"])

  writeCredential(renewed)
  expect((await request(false, false)).status).toBe(200)
  expect(launches).toEqual(["first", "renewed"])
  expect(requests).toBe(0)
})

test("a late terminal OAuth refusal does not exclude the bearer already replacing it", async () => {
  setUpProfile(true)
  process.env.MERIDIAN_ROUTING = "priority"
  refusal = { error: "Claude Code returned an error result: Failed to authenticate: OAuth session expired and could not be refreshed" }
  beforeRefusal = async () => { writeCredential(renewed) }

  expect((await request(false, false)).status).toBe(429)
  expect((await request(false, false)).status).toBe(200)
  expect(launches).toEqual(["first", "renewed"])
})

function injectedPush(accessToken: string, expiresAt: number, source = "synthetic-master") {
  return { version: 1, generatedAt: new Date().toISOString(), source, chatgpt: [],
    claude: [{ id: "fixture-profile", accessToken, expiresAt }] }
}

async function pushInjected(accessToken: string, expiresAt: number): Promise<Response> {
  return proxy.app.fetch(new Request("http://localhost/profiles/injected-tokens", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() },
    body: JSON.stringify(injectedPush(accessToken, expiresAt)),
  }), { incoming: { socket: { remoteAddress: "127.0.0.1" } } })
}

function installDemandFixture(command: string, accessToken?: string, source?: string): void {
  const helper = join(root, "refresh helper")
  if (accessToken !== undefined) {
    writeFileSync(join(root, "next-injection.json"), JSON.stringify({
      ...injectedPush(accessToken, Date.now() + 60_000, source), generation: randomUUID(),
    }), { mode: 0o600 })
  }
  writeFileSync(helper, `#!/bin/sh
set -eu
[ "$#" = 1 ] && [ "$1" = demand ] || exit 2
cd "\${0%/*}"
printf '%s\\n' "$1" >> demands
${command}
`, { mode: 0o700 })
  process.env.MERIDIAN_CLAUDE_ACCESS_REFRESH_HELPER = helper
}

test.each(sqliteWitness ? [false] : [false, true])("a pinned injected Claude refusal demands and uses a rotated snapshot on the same request (stream=%s)", async stream => {
  if (sqliteWitness) {
    expect(telemetryStore.countInjectedClaudeRefusals).toBeDefined()
    const historyAt = Date.now() - 25 * 3_600_000
    telemetryStore.record({ requestId: "synthetic-coverage", timestamp: historyAt, model: "sonnet", mode: "non-stream",
      isResume: false, isPassthrough: false, status: 200, queueWaitMs: 0, proxyOverheadMs: 0, ttfbMs: null,
      upstreamDurationMs: 0, totalDurationMs: 0, contentBlocks: 0, textEvents: 0, error: null })
    setSystemTime(new Date(historyAt))
    diagnosticLog.log({ level: "info", category: "session", message: "synthetic coverage" })
    setSystemTime()
  }
  expectInjectedRoot = true
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("/bin/mv next-injection.json injected-tokens.json", renewed)

  const response = await request(stream)

  expect(response.status).toBe(200)
  expect(response.text).toContain("fixture-ok")
  expect(launches).toEqual(["first", "renewed"])
  expect(readFileSync(join(root, "demands"), "utf8")).toBe("demand\n")
  expect(requests).toBe(0)
  if (stream) {
    const starts = response.text.split("\n").filter(line => line.includes('meridian-info.flush;desc="upstream-start"'))
    expect(starts.map(line => line.includes("meridian.retry;dur="))).toEqual([false, true])
  }
  const metric = telemetryStore.getRecent({ limit: 1 })[0]
  expect(metric).toMatchObject({ status: 200, profileId: "fixture-profile" })
  expect(diagnosticLog.getRecent({ category: "auth" }).filter(log => log.requestId === metric?.requestId)).toEqual([
    expect.objectContaining({ level: "warn", message: injectedClaudeRefusalMarker("fixture-profile") }),
  ])
  if (sqliteWitness) {
    setSystemTime(new Date(Date.now() + 1))
    const aggregate = await proxy.app.fetch(new Request("http://localhost/telemetry/injected-claude-refusals"))
    expect(aggregate.status).toBe(200)
    expect(await aggregate.json()).toEqual({ counts: [{ profileId: "fixture-profile", count: 1 }] })
  }
})

test("a recovered injection contributes one persisted refusal to the aggregate", () => {
  const child = spawnSync(process.execPath, ["test", import.meta.path, "-t", "rotated snapshot"], {
    env: { ...process.env, SDK_AUTH_SQLITE_WITNESS: "1" }, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
  })
  expect(child.status, `${child.stdout ?? ""}${child.stderr ?? ""}`).toBe(0)
}, 12_000)

test("a bare explicit SDK HTTP 401 is eligible without an assistant error row", async () => {
  expectInjectedRoot = true
  refusal = { error: 'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}' }
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("/bin/mv next-injection.json injected-tokens.json", renewed)

  const response = await request()

  expect(response.status).toBe(200)
  expect(launches).toEqual(["first", "renewed"])
  expect(readFileSync(join(root, "demands"), "utf8")).toBe("demand\n")
})

test.each([
  { name: "local not-logged-in evidence", assistant: "Not logged in", error: "no HTTP response", status: 401 },
  { name: "an opaque exit", error: "Claude Code process exited with code 1", status: 401 },
  { name: "a transient process stop", error: "Claude Code process exited with code 143", status: 503 },
] as const)("does not demand or count an upstream refusal for $name", async ({ status, ...failure }) => {
  expectInjectedRoot = true
  refusal = failure
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("/bin/mv next-injection.json injected-tokens.json", renewed)

  const response = await request()

  expect(response.status).toBe(status)
  expect(launches).toEqual(["first"])
  expect(existsSync(join(root, "demands"))).toBe(false)
  const metric = telemetryStore.getRecent({ limit: 1 })[0]
  expect(metric).toMatchObject({ status, profileId: "fixture-profile" })
  expect(diagnosticLog.getRecent({ category: "auth" }).some(log => log.requestId === metric?.requestId)).toBe(false)
  if (status === 401) {
    expect((await request()).status).toBe(429)
    expect(launches).toEqual(["first"])
  }
})

/** For a turn that answers without waiting for the helper it started. */
async function demanded(expected: string): Promise<void> {
  const file = join(root, "demands")
  const deadline = AbortSignal.timeout(5_000)
  while (!deadline.aborted && (!existsSync(file) || readFileSync(file, "utf8").length < expected.length)) await new Promise(resolve => setImmediate(resolve))
  expect(readFileSync(file, "utf8")).toBe(expected)
}

/** Another push lands once the turn has read its account's access and before its child gets it. */
function pushBeforeDispatch(event = "upstream.start"): void {
  observeClaudeLog = seen => {
    if (seen !== event) return
    observeClaudeLog = undefined
    renameSync(join(root, "next-injection.json"), join(root, "injected-tokens.json"))
  }
}

test.each([
  { bearer: "the same bearer", accessToken: initial, launched: "first", stream: false },
  { bearer: "the same bearer", accessToken: initial, launched: "first", stream: true },
  { bearer: "a renewed bearer", accessToken: renewed, launched: "renewed", stream: false },
  { bearer: "a renewed bearer", accessToken: renewed, launched: "renewed", stream: true },
])("a push of $bearer right before dispatch serves the turn (stream=$stream)", async ({ accessToken, launched, stream }) => {
  expectInjectedRoot = true
  rejectInitial = false
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("exit 9", accessToken)
  pushBeforeDispatch()

  const response = await request(stream)

  expect(response.status).toBe(200)
  expect(response.text).toContain("fixture-ok")
  expect(launches).toEqual([launched])
  expect(existsSync(join(root, "demands"))).toBe(false)
})

test("a push right before dispatch that leaves the account no usable access keeps the retryable admission error", async () => {
  expectInjectedRoot = true
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("exit 9")
  writeFileSync(join(root, "next-injection.json"), JSON.stringify({ ...injectedPush(renewed, Date.now() - 1), generation: randomUUID() }), { mode: 0o600 })
  pushBeforeDispatch()

  const response = await request()

  expect(response.status).toBe(503)
  expect(JSON.parse(response.text).error.recovery).toEqual({ kind: "retry", retry_at: null, reason: "meridian_busy" })
  expect(launches).toEqual([])
  expect(existsSync(join(root, "demands"))).toBe(false)
  const metric = telemetryStore.getRecent({ limit: 1 })[0]
  expect(metric).toMatchObject({ status: 503, profileId: "fixture-profile" })
  expect(diagnosticLog.getRecent({ category: "auth" }).some(log => log.requestId === metric?.requestId)).toBe(false)
  expect((await pushInjected(renewed, Date.now() + 60_000)).status).toBe(200)
  expect((await request()).status).toBe(200)
  expect(launches).toEqual(["renewed"])
})

test("a bearer taken from a push right before dispatch is the one its refusal closes", async () => {
  expectInjectedRoot = true
  rejectRenewed = true
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("exit 9", renewed)
  pushBeforeDispatch()

  expect((await request()).status).toBe(401)
  expect((await request()).status).toBe(429)
  expect(launches).toEqual(["renewed"])
  rejectInitial = false
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  expect((await request()).status).toBe(200)
  expect(launches).toEqual(["renewed", "first"])
})

test("a spent limit found on a bearer taken right before dispatch counts for that bearer", async () => {
  expectInjectedRoot = true
  process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
  refusal = { error: "You've hit your session limit · resets 11:59pm (UTC)" }
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("exit 9", initial)
  pushBeforeDispatch()

  expect((await request()).status).toBe(429)
  expect(launches).toEqual(["first"])
  const health = await proxy.app.fetch(new Request("http://localhost/health"))
  expect(await health.json()).toMatchObject({ claudeRoutability: { status: "unavailable", reason: "no_routable_profile" } })
})

const terminalOAuth = { error: "Claude Code returned an error result: Failed to authenticate: OAuth session expired and could not be refreshed" }

test.each([false, true])("exact injected terminal OAuth retries a newer push on the same seat (stream=%s)", async stream => {
  expectInjectedRoot = true
  process.env.MERIDIAN_ROUTING = "priority"
  refusal = terminalOAuth
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("/bin/mv next-injection.json injected-tokens.json", renewed)

  const response = await request(stream, false)
  expect(response.status).toBe(200)
  expect(response.text).toContain("fixture-ok")
  expect(launches).toEqual(["first", "renewed"])
})

test("a refused bearer taken from a push right before dispatch is replaced on the same request", async () => {
  expectInjectedRoot = true
  process.env.MERIDIAN_ROUTING = "priority"
  refusal = terminalOAuth
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("exit 9", initial)
  pushBeforeDispatch()
  beforeRefusal = async () => { expect((await pushInjected(renewed, Date.now() + 60_000)).status).toBe(200) }

  const response = await request(false, false)

  expect(response.status).toBe(200)
  expect(launches).toEqual(["first", "renewed"])
  expect(existsSync(join(root, "demands"))).toBe(false)
})

test("the repeat after a refused bearer takes no access but its replacement", async () => {
  expectInjectedRoot = true
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("exit 9", renewed)
  beforeRefusal = async () => { expect((await pushInjected(renewed, Date.now() + 60_000)).status).toBe(200) }
  pushBeforeDispatch("injected_access.retrying")

  const response = await request()

  expect(response.status).toBe(401)
  expect(JSON.parse(response.text)).toMatchObject({ error: { type: "authentication_error" } })
  expect(launches).toEqual(["first"])
})

test.each([false, true])("exact injected terminal OAuth parks only before exposure when no replacement arrives (exposed=%s)", async exposed => {
  expectInjectedRoot = true
  process.env.MERIDIAN_ROUTING = "priority"
  refusal = terminalOAuth
  exposureBefore401 = exposed ? "text" : undefined
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("exit 9")

  const response = await request(true, false)
  expect(launches).toEqual(["first"])
  expect(response.text.includes('"code":"no_routable_account"')).toBe(!exposed)
  // The account's other turns need the newer access even when this one cannot be sent again.
  await demanded("demand\n")
  if (exposed) expect(response.text).toContain("before-refusal")
})

test("a proactive newer injection survives the refusal fence and needs no demand", async () => {
  expectInjectedRoot = true
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("exit 9")
  beforeRefusal = async () => {
    const push = await pushInjected(renewed, Date.now() + 60_000)
    expect(await push.json()).toMatchObject({ accepted: { claude: ["fixture-profile"] } })
  }

  const response = await request()

  expect(response.status).toBe(200)
  expect(launches).toEqual(["first", "renewed"])
  expect(existsSync(join(root, "demands"))).toBe(false)
  expect(requests).toBe(0)
})

test("concurrent refusals share one nudge and wait for a later trusted push after acknowledgement", async () => {
  expectInjectedRoot = true
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("exit 0")
  const bothLaunched = Promise.withResolvers<void>()
  beforeRefusal = async () => {
    if (launches.length === 2) bothLaunched.resolve()
    await bothLaunched.promise
  }
  const awaitingPush = Promise.withResolvers<void>()
  observeClaudeLog = event => {
    if (event === "injected_access.awaiting_push") awaitingPush.resolve()
  }
  const pending = [request(), request(true)] as const
  await Promise.race([
    awaitingPush.promise,
    Promise.race(pending).then(() => { throw new Error("Request finished before its acknowledged nudge received a push") }),
  ])

  expect((await pushInjected(renewed, Date.now() + 60_000)).status).toBe(200)
  const responses = await Promise.all(pending)

  expect(responses.map(response => response.status)).toEqual([200, 200])
  for (const response of responses) expect(response.text).toContain("fixture-ok")
  expect(launches).toEqual(["first", "first", "renewed", "renewed"])
  expect(readFileSync(join(root, "demands"), "utf8")).toBe("demand\n")
  expect(requests).toBe(0)
}, 10_000)

test.each([
  { name: "no replacement", command: "exit 0" },
  { name: "the same bearer in a newer snapshot", command: "/bin/mv next-injection.json injected-tokens.json", bearer: initial },
  { name: "a changed snapshot source", command: "/bin/mv next-injection.json injected-tokens.json", bearer: renewed, source: "other-synthetic-master" },
  { name: "a failed helper", command: "exit 9" },
] as const)("injected refusal stays a 401 after $name", async ({ command, ...fixture }) => {
  expectInjectedRoot = true
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture(command, "bearer" in fixture ? fixture.bearer : undefined, "source" in fixture ? fixture.source : undefined)

  const response = await request()

  expect(response.status).toBe(401)
  expect(JSON.parse(response.text)).toMatchObject({ error: { type: "authentication_error" } })
  expect(launches).toEqual(["first"])
  expect(readFileSync(join(root, "demands"), "utf8")).toBe("demand\n")
  expect(requests).toBe(0)
}, 20_000)

/** Two accounts under pool routing, both on pushed access; the first in the order is the fixture profile. */
async function pushedPool() {
  process.env.MERIDIAN_ROUTING = "priority"
  process.env.MERIDIAN_PROFILE_ORDER = "fixture-profile,other"
  process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
  configured.push({ id: "other", type: "claude-max", claudeConfigDir: join(root, "other") })
  const push = async (accessToken: string) => await proxy.app.fetch(new Request("http://localhost/profiles/injected-tokens", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() },
    body: JSON.stringify({ ...injectedPush(accessToken, Date.now() + 3_600_000), claude: [
      { id: "fixture-profile", accessToken, expiresAt: Date.now() + 3_600_000 }, { id: "other", accessToken: renewed, expiresAt: Date.now() + 3_600_000 }] }),
  }), { incoming: { socket: { remoteAddress: "127.0.0.1" } } })
  expect((await push(initial)).status).toBe(200)
  return push
}
const servedBy = (count: number) => telemetryStore.getRecent({ limit: count }).map(({ status, profileId }) => `${status} ${profileId}`).toSorted()

test.each([false, true])("the turns of an account whose pushed access is refused stay on it until the newer access arrives (stream=%s)", async stream => {
  const push = await pushedPool()
  installDemandFixture("exit 0")
  const acknowledged = Promise.withResolvers<void>()
  const bothWaiting = Promise.withResolvers<void>()
  let waiting = 0
  observeClaudeLog = event => {
    if (event === "injected_access.awaiting_push") acknowledged.resolve()
    if (event === "injected_access.turn_waiting" && ++waiting === 2) bothWaiting.resolve()
  }

  const refused = request(stream, false)
  await Promise.race([acknowledged.promise, refused.then(() => { throw new Error("the refused turn did not wait") })])
  const others = [request(stream, false), request(stream, false)]
  // Another account's renewal is pushed first: the refused access comes along unchanged and is not tried again.
  expect((await push(initial)).status).toBe(200)
  await Promise.race([bothWaiting.promise, Promise.race(others).then(() => { throw new Error("a turn left without waiting") })])
  expect(launches).toEqual(["first"])
  expect((await push(renewed)).status).toBe(200)

  const responses = await Promise.all([refused, ...others])
  expect(responses.map(response => response.status)).toEqual([200, 200, 200])
  for (const response of responses) expect(response.text).toContain("fixture-ok")
  expect(launches).toEqual(["first", "renewed", "renewed", "renewed"])
  expect(servedBy(3)).toEqual(["200 fixture-profile", "200 fixture-profile", "200 fixture-profile"])
  expect(readFileSync(join(root, "demands"), "utf8")).toBe("demand\n")
}, 20_000)

test("an account whose newer access never comes closes when the wait ends, for every turn that waited and without a bench", async () => {
  const push = await pushedPool()
  // The machine that owns the login cannot be reached: the helper gives up, and so do the turns.
  installDemandFixture("while [ ! -e give-up ]; do /bin/sleep 0.05; done\nexit 9")
  const seen = Promise.withResolvers<void>()
  beforeRefusal = async () => { seen.resolve() }
  const refused = request(false, false)
  await seen.promise
  const asked = AbortSignal.timeout(5_000)
  while (!existsSync(join(root, "demands"))) { if (asked.aborted) throw new Error("no demand"); await new Promise(resolve => setImmediate(resolve)) }
  const joined = Promise.withResolvers<void>()
  observeClaudeLog = event => { if (event === "injected_access.turn_waiting") joined.resolve() }
  const waiting = request(false, false)
  await Promise.race([joined.promise, waiting.then(() => { throw new Error("the second turn did not wait") })])
  writeFileSync(join(root, "give-up"), "")

  expect((await Promise.all([refused, waiting])).map(response => response.status)).toEqual([200, 200])
  expect(servedBy(2)).toEqual(["200 other", "200 other"])
  // Closed at once for the next turn, which asks for nothing again.
  expect((await request(false, false)).status).toBe(200)
  expect(launches.filter(launch => launch === "first")).toEqual(["first"])
  expect(readFileSync(join(root, "demands"), "utf8")).toBe("demand\n")
  // It was never spent, so the next newer access opens it again: a new conversation goes there.
  expect((await push(renewed)).status).toBe(200)
  const fresh = await proxy.app.fetch(new Request("http://localhost/v1/messages", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(makeRequest({ stream: false, messages: [{ role: "user", content: "another conversation" }] })) }))
  expect(fresh.status).toBe(200)
  expect(servedBy(1)).toEqual(["200 fixture-profile"])
}, 20_000)

test("a hanging demand is killed and the original injected refusal surfaces", async () => {
  expectInjectedRoot = true
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("printf '%s\\n' \"$$\" > helper-pid\nexec /bin/sleep 30")

  const response = await request()

  expect(response.status).toBe(401)
  expect(JSON.parse(response.text)).toMatchObject({ error: { type: "authentication_error" } })
  expect(launches).toEqual(["first"])
  expect(readFileSync(join(root, "demands"), "utf8")).toBe("demand\n")
  const pid = Number(readFileSync(join(root, "helper-pid"), "utf8"))
  const reapingDeadline = performance.now() + 1_000
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") break
      throw error
    }
    if (performance.now() >= reapingDeadline) throw new Error("Timed-out helper was not reaped")
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}, 10_000)

test.each([false, true])("the replacement's own refusal is terminal on the same request (stream=%s)", async stream => {
  expectInjectedRoot = true
  rejectRenewed = true
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("/bin/mv next-injection.json injected-tokens.json", renewed)

  const response = await request(stream)

  expect(response.status).toBe(stream ? 200 : 401)
  expect(response.text).toContain('"authentication_error"')
  expect(launches).toEqual(["first", "renewed"])
  await demanded("demand\ndemand\n")
  expect(requests).toBe(0)
})

test.each([
  { stream: false, exposure: "text" }, { stream: true, exposure: "text" },
  { stream: false, exposure: "tool" }, { stream: true, exposure: "tool" },
  { stream: true, exposure: "stream_event" }, { stream: true, exposure: "assistant_only" }, { stream: true, exposure: "stream_tool" },
] as const)("injected refusal stays terminal after $exposure (stream=$stream)", async ({ stream, exposure }) => {
  expectInjectedRoot = true
  process.env.MERIDIAN_PASSTHROUGH = "0"
  exposureBefore401 = exposure
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  installDemandFixture("/bin/mv next-injection.json injected-tokens.json", renewed)

  const response = await request(stream)

  expect(response.status).toBe(stream ? 200 : 401)
  expect(response.text).toContain('"authentication_error"')
  if (stream && exposure === "text") expect(response.text).toContain("before-refusal")
  if (exposure === "stream_event") expect(response.text).toContain("event: message_start")
  if (exposure === "stream_tool") expect(response.text).toContain('"id":"observed-tool"')
  expect(launches).toEqual(["first"])
  expect(toolEffects).toBe(exposure === "tool" ? 1 : 0)
  // The account's other turns need the newer access even when this one cannot be sent again.
  await demanded("demand\n")
  expect(requests).toBe(0)
})

test.each([false, true])("injected Claude access stays isolated; 401 disables it until the next push without renewal (stream=%s)", async stream => {
  expectInjectedRoot = true
  updateAdapterFeatures("opencode", { sharedMemory: true })
  expect((await pushInjected(initial, Date.now() + 60_000)).status).toBe(200)
  const health = await proxy.app.fetch(new Request("http://localhost/health"))
  expect(health.status).toBe(200)
  expect(await health.json()).toMatchObject({ status: "healthy", auth: { loggedIn: true, loginState: "needs_login", credentialSource: "injected" } })
  const rejected = await request(stream)
  expect(rejected.text.includes(initial)).toBe(false)
  expect((await request()).status).toBe(429)
  expect(launches).toEqual(["first"])
  expect((await pushInjected(renewed, Date.now() + 60_000)).status).toBe(200)
  expect((await request()).status).toBe(200)
  expect(launches).toEqual(["first", "renewed"])
  expect(requests).toBe(0)
})

test.each(["unknown", "expired", "absent"] as const)("expired pushed access waits for another push with %s native access when fallback is unavailable", async own => {
  const expiry = Date.now() + 60_000
  expect((await pushInjected(initial, expiry)).status).toBe(200)
  if (own !== "absent") process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
  if (own === "expired") writeFileSync(join(profile, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
    accessToken: renewed, expiresAt: expiry, refreshToken: "synthetic-native-grant",
  } }))
  if (own === "absent") writeFileSync(join(profile, ".credentials.json"), "{}")
  installDemandFixture("exit 9")
  setSystemTime(new Date(expiry + 1))
  const response = await proxy.app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", "x-meridian-profile": "fixture-profile" },
    body: JSON.stringify(makeRequest({ stream: false })),
  }))
  expect(response.status).toBe(429)
  expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0)
  expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(60)
  const body = await response.json() as { error: { code: string; message: string; profiles: { id: string; reason: string }[] } }
  expect(body.error.code).toBe("no_routable_account")
  expect(body.error.message.startsWith("No routable Claude account: ")).toBe(true)
  expect(body.error.profiles).toEqual([expect.objectContaining({ id: "fixture-profile", reason: "awaiting_push" })])
  expect(body.error).toMatchObject({ recovery: { kind: "wait", retry_at: null, reason: "awaiting_push" } })
  expect(launches).toEqual([])
  expect(existsSync(join(root, "demands"))).toBe(false)
  expect(requests).toBe(0)
})

test.each([
  { pushing: true, own: "none", recovery: { kind: "wait", retry_at: null, reason: "awaiting_push" } },
  { pushing: false, own: "none", recovery: { kind: "person", retry_at: null, reason: "signed_out" } },
  { pushing: false, own: "renewable", recovery: { kind: "wait", retry_at: null, reason: "awaiting_push" } },
] as const)("refused or lapsed pushed access waits only while something brings it back (pushing=$pushing, own login=$own)", async ({ pushing, own, recovery }) => {
  process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
  const generatedAt = new Date(Date.now() - (pushing ? 35 : 45) * 60_000).toISOString()
  writeFileSync(join(root, "injected-tokens.json"), JSON.stringify({ ...injectedPush(initial, Date.now() - 1), generatedAt, generation: randomUUID() }), { mode: 0o600 })
  // Its access has run out; the process that owns the login renews it.
  if (own === "renewable") writeFileSync(join(profile, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
    accessToken: renewed, refreshToken: "synthetic-native-grant", expiresAt: Date.now() - 1,
  } }))
  for (const pinned of [true, false]) {
    const response = await request(false, pinned)
    expect(response.status).toBe(429)
    expect(JSON.parse(response.text).error).toMatchObject({ code: "no_routable_account", recovery })
  }
  expect(launches).toEqual([])
})

test.each([true, false])("route availability turns positive for a signed-out account once another machine pushes its access (pinned=%s)", async pinned => {
  process.env.MERIDIAN_ROUTING = "priority"
  const model = "claude-sonnet-4-6"
  clearOAuthUsageForProfile("fixture-profile (pushed)")
  clearAccountModels("fixture-profile (pushed)")
  const read = Promise.withResolvers<void>()
  const authorizations: Array<string | null> = []
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input))
    authorizations.push(new Headers(init?.headers).get("authorization"))
    const resets_at = new Date(Date.now() + 3_600_000).toISOString()
    if (url.pathname === "/api/oauth/usage") return Response.json({ five_hour: { utilization: 20, resets_at }, seven_day: { utilization: 40, resets_at }, extra_usage: { is_enabled: false } })
    if (url.pathname !== "/v1/models") throw new Error(`Unexpected request: ${url.pathname}`)
    setImmediate(read.resolve)
    return Response.json({ data: [{ id: model, capabilities: { effort: { supported: true, high: { supported: true } } } }] })
  }, { preconnect: globalThis.fetch.preconnect }))
  const available = async (): Promise<boolean> => {
    const response = await proxy.app.fetch(new Request(`http://localhost/profiles/route-availability?provider=claude&model=${model}&variant=high`,
      { headers: pinned ? { "x-meridian-profile": "fixture-profile" } : {} }))
    return (await response.json() as { available: boolean }).available
  }
  expect(await available()).toBe(false)
  expect(authorizations).toEqual([])

  expect((await pushInjected(renewed, Date.now() + 3_600_000)).status).toBe(200)
  let polls = 0
  // Each question starts at most the next missing read; the last one answers.
  const answered = (async () => { while (!await available()) { polls++; await new Promise(resolve => setImmediate(resolve)) } })()
  await Promise.race([answered, new Promise((_, reject) => AbortSignal.timeout(8_000).addEventListener("abort", () => reject(new Error("never available"))))])
  await read.promise
  expect(polls).toBeGreaterThan(0)
  // One read of each, however often it was asked, and only with the pushed access.
  expect(authorizations).toEqual([`Bearer ${renewed}`, `Bearer ${renewed}`])
  expect(launches).toEqual([])
}, 10_000)

test.each([
  { first: "has room", used: 20, expected: ["usage a", "models a"] },
  { first: "is spent", used: 100, expected: ["usage a", "usage b", "models b"] },
])("a Claude usage reading with room has that account's model list read without a further question (the first account $first)", async ({ used, expected }) => {
  process.env.MERIDIAN_ROUTING = "priority"
  process.env.MERIDIAN_PROFILE_ORDER = "a,b"
  const model = "claude-sonnet-4-6", expiresAt = Date.now() + 3_600_000
  configured.splice(0, configured.length, ...["a", "b"].map(id => ({ id, claudeConfigDir: join(root, id) })))
  for (const id of ["a", "b"]) { clearOAuthUsageForProfile(`${id} (pushed)`); clearAccountModels(`${id} (pushed)`) }
  const reads: string[] = []
  const listAsked = Promise.withResolvers<void>()
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const { pathname } = new URL(String(input)), id = new Headers(init?.headers).get("authorization")?.replace("Bearer pushed-", "")
    const resets_at = new Date(expiresAt).toISOString()
    if (pathname === "/api/oauth/usage") {
      reads.push(`usage ${id}`)
      return Response.json({ five_hour: { utilization: id === "a" ? used : 20, resets_at }, seven_day: { utilization: 40, resets_at }, extra_usage: { is_enabled: false } })
    }
    reads.push(`models ${id}`)
    listAsked.resolve()
    return Response.json({ data: [{ id: model, capabilities: { effort: { supported: true, high: { supported: true } } } }] })
  }, { preconnect: globalThis.fetch.preconnect }))
  try {
    writeFileSync(join(root, "injected-tokens.json"), JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), generation: randomUUID(), source: "master",
      claude: ["a", "b"].map(id => ({ id, accessToken: `pushed-${id}`, expiresAt })), chatgpt: [] }), { mode: 0o600 })
    const ask = async () => await (await proxy.app.fetch(new Request(
      `http://localhost/profiles/route-availability?provider=claude&model=${model}&variant=high`))).json() as { available: boolean; reason?: string }
    expect(await ask()).toMatchObject({ available: false, reason: "usage_unread" })
    const deadline = AbortSignal.timeout(8_000)
    if (used < 100) await Promise.race([listAsked.promise,
      new Promise<never>((_, reject) => deadline.addEventListener("abort", () => reject(new Error(`never, after ${reads}`))))])
    const seen = new Set<string | undefined>()
    for (let answer = await ask(); !answer.available; answer = await ask()) {
      if (deadline.aborted) throw new Error(`never, after ${reads}`)
      seen.add(answer.reason)
      await new Promise(resolve => setImmediate(resolve))
    }
    expect(reads).toEqual([...expected])
    // A list still on its way does not mean that the account lacks the model.
    expect([...seen]).not.toContain("model_not_offered")
    expect(launches).toEqual([])
  } finally {
    network.mockRestore()
  }
}, 10_000)

test("route availability reaches every pushed Claude account, and a slow Claude read keeps no ChatGPT seat waiting", async () => {
  process.env.MERIDIAN_ROUTING = "priority"
  process.env.MERIDIAN_PROFILE_ORDER = "a,b,c"
  const model = "claude-sonnet-4-6", sol = "gpt-6.2-sol"
  const ids = ["a", "b", "c"]
  configured.splice(0, configured.length, ...ids.map(id => ({ id, claudeConfigDir: join(root, id) })))
  for (const id of ids) { clearOAuthUsageForProfile(`${id} (pushed)`); clearAccountModels(`${id} (pushed)`) }
  resetCodexUsageCache()
  const start = Date.now(), expiresAt = start + 3_600_000
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const seat = `${part({ alg: "RS256" })}.${part({ exp: Math.floor(expiresAt / 1000), "https://api.openai.com/auth": {
    chatgpt_account_id: "workspace", chatgpt_account_user_id: "user__workspace", chatgpt_user_id: "user", chatgpt_plan_type: "pro" } })}.sig`
  const usageReads: Array<string | undefined> = []
  let hold: Promise<void> | undefined
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input)), bearer = new Headers(init?.headers).get("authorization")
    const resets_at = new Date(Date.now() + 3_600_000).toISOString(), reset_at = Math.floor(Date.now() / 1000) + 3600
    if (url.pathname === "/api/oauth/usage") {
      const id = ids.find(candidate => bearer === `Bearer pushed-${candidate}`)
      usageReads.push(id)
      await hold
      return Response.json({ five_hour: { utilization: id === "c" ? 20 : 100, resets_at }, seven_day: { utilization: 40, resets_at }, extra_usage: { is_enabled: false } })
    }
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: model, capabilities: { effort: { supported: true, high: { supported: true } } } }] })
    if (url.pathname.endsWith("/codex/models")) return Response.json({ models: [{ slug: sol, visibility: "list", available_in_plans: ["pro"], supported_reasoning_levels: [{ effort: "high" }] }] })
    if (url.pathname.endsWith("/wham/usage")) return Response.json({ user_id: "user", account_id: "workspace", plan_type: "pro",
      rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 604_800, reset_at } } })
    return new Response("{}", { status: 503 })
  }, { preconnect: globalThis.fetch.preconnect }))
  const ask = async (provider: string, wanted: string) => await (await proxy.app.fetch(new Request(
    `http://localhost/profiles/route-availability?provider=${provider}&model=${wanted}&variant=high`))).json() as { available: boolean; reason?: string }
  const until = async (done: () => Promise<boolean> | boolean) => {
    const deadline = AbortSignal.timeout(8_000)
    while (!await done()) { if (deadline.aborted) throw new Error("never"); await new Promise(resolve => setImmediate(resolve)) }
  }
  try {
    const push = { version: 1, generatedAt: new Date().toISOString(), generation: randomUUID(), source: "master",
      claude: ids.map(id => ({ id, accessToken: `pushed-${id}`, expiresAt })),
      chatgpt: [{ name: "seat", accountUserId: "user__workspace", accountId: "workspace", email: null, accessToken: seat, expiresAt }] }
    writeFileSync(join(root, "injected-tokens.json"), JSON.stringify(push), { mode: 0o600 })
    // Questions far enough apart that the first accounts are due again before the last was read.
    for (const [question, id] of ids.entries()) {
      setSystemTime(new Date(start + question * 121_000))
      await ask("claude", model)
      await until(() => usageReads.length > question)
      expect(usageReads.at(-1)).toBe(id)
    }
    await until(async () => (await ask("claude", model)).available)

    const release = Promise.withResolvers<void>()
    hold = release.promise
    setSystemTime(new Date(start + 3 * 121_000))
    const before = usageReads.length
    await ask("claude", model)
    await until(() => usageReads.length > before)
    await until(async () => (await ask("chatgpt", sol)).available)
    release.resolve()
    expect(launches).toEqual([])
  } finally {
    network.mockRestore()
  }
}, 20_000)

test.each([
  { missing: "its usage and model list", usageRead: false },
  { missing: "only its model list", usageRead: true },
])("a question about a loaner tier has an account of that tier read, and no other: $missing", async ({ usageRead }) => {
  const model = "claude-sonnet-4-6", now = Date.now()
  configured.splice(0, configured.length, ...["a", "b"].map(id => ({ id, claudeConfigDir: join(root, id) })))
  for (const id of ["a", "b"]) { clearOAuthUsageForProfile(`${id} (pushed)`); clearAccountModels(`${id} (pushed)`) }
  const resets_at = new Date(now + 3_600_000).toISOString()
  const usage = () => Response.json({ five_hour: { utilization: 20, resets_at }, seven_day: { utilization: 40, resets_at }, extra_usage: { is_enabled: false } })
  const reads: string[] = []
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const { pathname } = new URL(String(input))
    reads.push(`${pathname} ${new Headers(init?.headers).get("authorization")}`)
    // With the reading there already, nothing but the question itself can start the read of the model list.
    if (pathname === "/api/oauth/usage") return usageRead ? new Promise<Response>(() => {}) : usage()
    return Response.json({ data: [{ id: model, capabilities: { effort: { supported: true, high: { supported: true } } } }] })
  }, { preconnect: globalThis.fetch.preconnect }))
  try {
    writeFileSync(join(root, "injected-tokens.json"), JSON.stringify({ version: 1, generatedAt: new Date(now).toISOString(), generation: randomUUID(), source: "master",
      claude: ["a", "b"].map(id => ({ id, accessToken: `pushed-${id}`, expiresAt: now + 3_600_000 })), chatgpt: [] }), { mode: 0o600 })
    const saved = await proxy.app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ routingLoanerTiers: { version: 1, pools: { anthropic: {
        observedAt: now, validUntil: now + 120_000, profiles: ["a", "b"], prioritized: ["b"], unrestricted: ["b"] } } } }),
    }))
    expect(saved.status).toBe(200)
    if (usageRead) await fetchOAuthUsage({ profileId: "b (pushed)", force: true, fetchImpl: async () => usage(),
      store: { read: async () => ({ claudeAiOauth: { accessToken: "pushed-b", refreshToken: "", expiresAt: now + 3_600_000 } }), write: async () => false } })
    const ask = async () => await (await proxy.app.fetch(new Request(
      `http://localhost/profiles/route-availability?provider=claude&model=${model}&variant=high&loaner_tier=prioritized`))).json() as { available: boolean; reason?: string }
    expect(await ask()).toMatchObject({ available: false, reason: usageRead ? "models_unread" : "usage_unread" })
    const deadline = AbortSignal.timeout(8_000)
    while (!(await ask()).available) { if (deadline.aborted) throw new Error("never"); await new Promise(resolve => setImmediate(resolve)) }
    expect(reads.toSorted()).toEqual(["/api/oauth/usage Bearer pushed-b", "/v1/models Bearer pushed-b"])
    expect(launches).toEqual([])
  } finally {
    network.mockRestore()
  }
}, 10_000)

test.each([
  { listed: "fixture-profile (pushed)", cut: true },
  { listed: "fixture-profile", cut: false },
])("a turn on pushed access follows the model list read with that access ($listed)", async ({ listed, cut }) => {
  const events: string[] = []
  observeClaudeLog = event => events.push(event)
  clearAccountModels()
  await fetchAccountModels({ cacheKey: listed, auth: async () => ({ Authorization: "Bearer fixture" }),
    fetchImpl: async () => Response.json({ data: [{ id: "claude-sonnet-5-5", max_input_tokens: 20_000 }] }) })
  expect((await pushInjected(renewed, Date.now() + 3_600_000)).status).toBe(200)
  const messages = Array.from({ length: 61 }, (_, index) => ({ role: index % 2 === 0 ? "user" : "assistant", content: "word ".repeat(400) }))
  const response = await proxy.app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", "x-meridian-profile": "fixture-profile" },
    body: JSON.stringify(makeRequest({ stream: false, model: "claude-sonnet-5-5", messages })),
  }))
  expect(response.status).toBe(200)
  expect(launches).toEqual(["renewed"])
  expect(events.includes("session.replay_trimmed")).toBe(cut)
  clearAccountModels()
})

test.each(["pin", "priority pool", "read-only with a live native login"] as const)("expired pushed access dispatches natively via %s", async route => {
  const expiry = Date.now() + 60_000
  expect((await pushInjected(initial, expiry)).status).toBe(200)
  if (route === "priority pool") {
    configured.push({ id: "backup", type: "api", apiKey: suppliedKey })
    process.env.MERIDIAN_ROUTING = "priority"
    process.env.MERIDIAN_PROFILE_ORDER = "fixture-profile,backup"
  }
  if (route === "read-only with a live native login") {
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    setUpProfile()
  }
  setSystemTime(new Date(expiry + 1))

  const response = await request(false, route !== "priority pool")

  expect(response.status, response.text).toBe(200)
  expect(launches).toEqual(["native"])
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

/** Renews the fixture's login while its file refuses the write, so only memory holds the replacement. */
async function holdRenewal(): Promise<{ allowWrites(): void }> {
  const store: CredentialStore = { ...tokens.createPlatformCredentialStore({ claudeConfigDir: profile }), write: async () => false }
  expect(await tokens.refreshOAuthToken(store)).toBe(true)
  requests = 0
  return { allowWrites() { store.write = tokens.createPlatformCredentialStore({ claudeConfigDir: profile }).write } }
}

test("a child that would read the retired login itself waits until the renewed one is saved", async () => {
  setUpProfile(false)
  const { allowWrites } = await holdRenewal()

  for (const stream of [false, true]) {
    const refused = await request(stream)
    expect(refused.text).toContain("overloaded_error")
    if (!stream) expect(refused.status).toBe(503)
  }
  expect(launches).toEqual([])

  allowWrites()
  expect((await request()).status).toBe(200)
  expect(launches).toEqual(["native"])
  expect(requests).toBe(0)
})

test("a native cache keepalive does not launch while the renewed login is unsaved", async () => {
  setUpProfile(false)
  await registerKeepalive()
  await holdRenewal()

  expect(await (await requestBeat()).json()).toMatchObject({ outcome: "retry" })
  expect(launches).toEqual(["native"])
})

test("access-only custody serves a held login without waiting for its save", async () => {
  setUpProfile(true)
  await holdRenewal()

  expect((await request()).status).toBe(200)
  expect(launches).toEqual(["renewed"])
})

test("a 401 on a held login renews it although the store still refuses the save", async () => {
  setUpProfile(true)
  await holdRenewal()
  rejectRenewed = true
  beforeRefusal = async () => { rejectRenewed = false }

  expect((await request()).status).toBe(200)
  expect(launches).toEqual(["renewed", "renewed"])
  expect(requests).toBe(1)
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

test("a saved native keepalive does not dispatch through an expired push on a read-only instance", async () => {
  await registerKeepalive()
  expect(await (await pushInjected(initial, Date.now() + 60_000)).json()).toMatchObject({ accepted: { claude: ["fixture-profile"] } })
  process.env.MERIDIAN_CREDENTIALS_READONLY = "1"

  const beat = await requestBeat()

  expect(await beat.json()).toMatchObject({ outcome: "retry" })
  expect(launches).toEqual(["native"])
  expect(requests).toBe(0)
})

test.each(["api", "setup"] as const)("opt-in preserves %s auth and does not track a keepalive", async mode => {
  setUpProfile(true)
  configured[0] = mode === "api"
    ? { id: "fixture-profile", type: "api", apiKey: suppliedKey }
    : { id: "fixture-profile", type: "oauth-token", oauthToken: suppliedSetup }
  // An API-key profile has no config directory of its own.
  if (mode === "api") process.env.CLAUDE_CONFIG_DIR = join(root, "api-claude")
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
