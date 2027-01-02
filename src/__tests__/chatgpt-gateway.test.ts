/**
 * The ChatGPT gateway end to end over HTTP, with chatgpt.com mocked.
 *
 * Every guarantee here is paired with a control that proves the check can
 * fail: the never-refresh assertions against owned mode, where a refresh does
 * happen and the same spy sees it; the no-plugin assertions against the
 * Claude path, where the same plugin does run.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { assistantMessage, resolveMockSdkSessionId } from "./helpers"
import { fakeHookCommand } from "./fakeHookCommand"
import { hookDispatcherTestOverrides } from "../proxy/hooks"
import { CHATGPT_MODELS } from "../proxy/upstream/provider"

const savedPoolPath = process.env.MERIDIAN_CODEX_POOL_PATH
let sdkCalls = 0
installSdkMock(() => ({
  query: (params: unknown) => {
    sdkCalls++
    return (async function* () {
      yield { ...assistantMessage([{ type: "text", text: "claude-ok" }]), session_id: resolveMockSdkSessionId((params as { options?: unknown }).options, "sdk-chatgpt-1") }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "chatgpt-gateway.test.ts")
installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_ctx: unknown, fn: () => Promise<Response> | Response) => fn(),
}))

const sessionDir = mkdtempSync(join(tmpdir(), "chatgpt-gateway-sess-"))
process.env.CLAUDE_PROXY_SESSION_DIR = sessionDir
delete process.env.MERIDIAN_API_KEY

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { telemetryStore } = await import("../telemetry")
const { __setFetchOAuthUsageOverride, resetOAuthUsageCache } = await import("../proxy/oauthUsage")
const { getSetting, saveSettings } = await import("../settings")
const { resetCodexUsageCache } = await import("../proxy/codex/service")
const { __setChatGptLoginListenOverride } = await import("../proxy/chatgpt/login")
const { authLifecycleFor, noteRefreshRejected } = await import("../proxy/authLifecycle")
const { chatGptAuthLifecycleKey } = await import("../proxy/chatgpt/refresh")
const { ensureTokenRouteSecret, TOKEN_ROUTE_SECRET_HEADER } = await import("../proxy/tokenRouteSecret")
const { REFUSAL_READ_WAIT_MS } = await import("../proxy/pushedUsageReads")

const NOW = Date.now()
const CODEX_PREFIX = "https://chatgpt.com/backend-api/codex/"
const IMAGES_PREFIX = `${CODEX_PREFIX}images/`
const TOKEN_URL = "https://auth.openai.com/oauth/token"

interface UpstreamCall {
  url: string
  authorization: string | null
  accountId: string | null
  body: Record<string, unknown>
  meridianHeaders: string[]
}
let upstreamCalls: UpstreamCall[] = []
let tokenCalls = 0
let respond: (call: UpstreamCall, index: number) => Response | Promise<Response> = () => completed()
const CATALOG_URL = "https://chatgpt.com/backend-api/codex/models"
let catalogCalls: Array<{ authorization: string | null }> = []
let catalog: () => Response = () => new Response("{}", { status: 503 })
const WHAM_PREFIX = "https://chatgpt.com/backend-api/wham/"
let whamCalls: Array<{ url: string; method: string; authorization: string | null }> = []
let wham: (url: string, authorization: string | null) => Response | undefined = () => undefined
const realFetch = globalThis.fetch

function completed(text = "pong", extraHeaders: Record<string, string> = {}): Response {
  const events = [
    { type: "response.created", response: { id: "r1", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
    { type: "response.output_text.delta", delta: text },
    { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
    { type: "response.completed", response: { id: "r1", model: "gpt-6-luna", output: [], usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 10 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 2 } } } },
  ]
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream", "set-cookie": "must-not-leak=1", ...extraHeaders },
  })
}

/** `x-codex-*` window headers as the backend states them: width in minutes, reset in epoch seconds. */
function codexWindows(windows: Array<{ minutes: number; used: number; resetInS: number }>): Record<string, string> {
  const headers: Record<string, string> = {}
  windows.forEach((w, i) => {
    const position = i === 0 ? "primary" : "secondary"
    headers[`x-codex-${position}-window-minutes`] = String(w.minutes)
    headers[`x-codex-${position}-used-percent`] = String(w.used)
    headers[`x-codex-${position}-reset-at`] = String(Math.floor(Date.now() / 1000) + w.resetInS)
  })
  return headers
}
const rateLimited = (headers: Record<string, string>) =>
  new Response(JSON.stringify({ detail: "usage limit" }), { status: 429, headers: { "content-type": "application/json", ...headers } })
const refused = () => new Response(JSON.stringify({ detail: "Unauthorized" }), { status: 401, headers: { "content-type": "application/json" } })

function mockFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
  if (url === TOKEN_URL) {
    tokenCalls++
    return Promise.resolve(new Response(JSON.stringify({ access_token: "at-refreshed", refresh_token: "rt-rotated", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } }))
  }
  if (url.startsWith(CODEX_PREFIX) && init?.method === "POST") {
    const headers = new Headers(init.headers)
    const call = {
      url, authorization: headers.get("authorization"), accountId: headers.get("chatgpt-account-id"),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
      meridianHeaders: [...headers.keys()].filter(name => name.startsWith("x-meridian-")),
    }
    upstreamCalls.push(call)
    return Promise.resolve(respond(call, upstreamCalls.length - 1))
  }
  if (url.startsWith(`${CATALOG_URL}?`)) {
    catalogCalls.push({ authorization: new Headers(init?.headers).get("authorization") })
    return Promise.resolve(catalog())
  }
  if (url.startsWith(WHAM_PREFIX)) {
    const authorization = new Headers(init?.headers).get("authorization")
    whamCalls.push({ url, method: init?.method ?? "GET", authorization })
    const answer = wham(url, authorization)
    if (answer) return Promise.resolve(answer)
  }
  if (url.startsWith("https://chatgpt.com/")) return Promise.resolve(new Response("{}", { status: 503 }))
  return Promise.reject(new Error(`unexpected network call in test: ${url}`))
}

function account(n: number, extra: Record<string, unknown> = {}) {
  return {
    accountId: `workspace-${n}`, accountUserId: `user-${n}__workspace-${n}`, email: `seat${n}@example.test`,
    refreshToken: `rt-${n}`, accessToken: `at-${n}`, expiresAt: NOW + 3_600_000, addedAt: 1, lastUsed: 1, ...extra,
  }
}

let dir: string
const priorConfigDir = process.env.MERIDIAN_CONFIG_DIR
let poolDir: string
let poolPath: string
function writePool(accounts: unknown[]) {
  writeFileSync(poolPath, JSON.stringify({ version: 3, accounts, activeIndex: 0 }))
}
function snapshotPoolDir() {
  return { bytes: readFileSync(poolPath), entries: readdirSync(poolDir).sort() }
}

// The hook settings routes answer only a management client; with no API key
// that is a request on this machine to its loopback address.
const LOOPBACK_PEER = { incoming: { socket: { remoteAddress: "127.0.0.1" } } }
function hookRoute(app: { fetch: (request: Request, env?: unknown) => Response | Promise<Response> }, method: string, path: string, body?: unknown) {
  return app.fetch(new Request(`http://127.0.0.1${path}`, {
    method,
    headers: { host: "127.0.0.1:3456", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), LOOPBACK_PEER)
}

async function server(mode: string | undefined, plugin?: string) {
  if (mode === undefined) delete process.env.MERIDIAN_CHATGPT_CREDENTIALS
  else process.env.MERIDIAN_CHATGPT_CREDENTIALS = mode
  const pluginConfigPath = join(dir, "plugins.json")
  writeFileSync(pluginConfigPath, JSON.stringify({ plugins: plugin ? [{ path: plugin, enabled: true }] : [] }))
  const proxy = createProxyServer({ port: 0, host: "127.0.0.1", silent: false, pluginDir: join(dir, "no-plugins"), pluginConfigPath })
  await proxy.initPlugins?.()
  return proxy
}

function responses(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer any-client-key", ...headers },
    body: JSON.stringify(body),
  })
}

const LUNA = {
  model: "gpt-6-luna",
  stream: true,
  max_output_tokens: 32000,
  input: [{ role: "developer", content: "You are opencode." }, { role: "user", content: "hi" }],
  prompt_cache_key: "conversation-1", // gitleaks:allow - a conversation id, not a credential
}

const ATTRIBUTION_HEADERS = {
  "x-meridian-client": "voice-ai/0.9.3",
  "x-meridian-installation": "verify-client-id",
  "x-meridian-device": "m4max",
  "x-meridian-purpose": "test",
  "x-meridian-session": "verify-1",
  "x-meridian-source": "gateway-test",
  "x-meridian-future-metadata": "local-only",
} as const

const ATTRIBUTION = {
  client: { name: "voice-ai", version: "0.9.3", installation: "verify-client-id", device: "m4max" },
  purpose: "test",
  requestSource: "gateway-test",
} as const

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "chatgpt-gateway-"))
  process.env.MERIDIAN_CONFIG_DIR = join(dir, "meridian")
  poolDir = join(dir, "opencode")
  mkdirSync(poolDir)
  poolPath = join(poolDir, "oc-codex-multi-auth-accounts.json")
  process.env.MERIDIAN_CODEX_POOL_PATH = poolPath
  upstreamCalls = []
  tokenCalls = 0
  sdkCalls = 0
  respond = () => completed()
  catalogCalls = []
  catalog = () => new Response("{}", { status: 503 })
  whamCalls = []
  wham = () => undefined
  globalThis.fetch = mockFetch as typeof fetch
  telemetryStore.clear()
  await clearSessionCache()
  __setFetchOAuthUsageOverride(async () => null)
  // Another suite in the same process may have switched usage reads off, or
  // left a Claude `default` reading cached.
  resetOAuthUsageCache()
  saveSettings({ integrations: undefined })
})
afterEach(() => {
  __setFetchOAuthUsageOverride(null)
  saveSettings({
    chatGptActiveSeat: undefined, chatGptProfileNames: undefined, chatGptProfileAliases: undefined, profileOrder: undefined,
    routingExcludedProfiles: undefined, routingManagedExcludedProfiles: undefined, routingHeldProfiles: undefined, usageReserves: undefined, chatgpt: undefined, hooks: undefined, publicUrl: undefined,
    routingManagedReasons: undefined, allowForcingForbiddenProfile: undefined, forcedActiveProfile: undefined, forcedActiveChatGptProfile: undefined,
  })
  globalThis.fetch = realFetch
  resetCodexUsageCache()
  delete process.env.MERIDIAN_CHATGPT_CREDENTIALS
  if (savedPoolPath === undefined) delete process.env.MERIDIAN_CODEX_POOL_PATH
  else process.env.MERIDIAN_CODEX_POOL_PATH = savedPoolPath
  delete process.env.MERIDIAN_CHATGPT_STORE_PATH
  rmSync(dir, { recursive: true, force: true })
  if (priorConfigDir === undefined) delete process.env.MERIDIAN_CONFIG_DIR
  else process.env.MERIDIAN_CONFIG_DIR = priorConfigDir
})
afterAll(() => {
  rmSync(sessionDir, { recursive: true, force: true })
  delete process.env.CLAUDE_PROXY_SESSION_DIR
  mock.restore()
})

describe("ChatGPT gateway routing", () => {
  it("only unrestricted passes a local ChatGPT reserve and never dispatches a spent plan", async () => {
    writePool([account(0), account(1)])
    let used = 96
    respond = () => completed("pong", codexWindows([{ minutes: 10080, used, resetInS: 3 * 86400 }]))
    const { app } = await server("follow-external")
    const seat = "seat0-pace-0"
    await (await app.fetch(responses(LUNA, { "x-meridian-profile": seat }))).text()
    const observedAt = Date.now()
    const settings = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
        usageReserves: { [seat]: { seven_day: { floor: 95, ceiling: 95 } } },
        routingLoanerTiers: { version: 1, pools: { openai: {
          observedAt, validUntil: observedAt + 120_000, profiles: [seat, "seat1-pace-1"], prioritized: [seat], unrestricted: [seat],
        } } },
      }),
    }))
    expect(settings.status).toBe(200)
    const exact = (tier: string) => app.fetch(new Request("http://localhost/loaner-tiers/v1/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "x-meridian-loaner-tier": tier },
      body: JSON.stringify({ ...LUNA, stream: false }),
    }))
    expect((await exact("prioritized")).status).toBe(503)
    used = 100
    const lastPlanTurn = await exact("unrestricted")
    expect(lastPlanTurn.status).toBe(200)
    await lastPlanTurn.text()
    expect((await exact("unrestricted")).status).toBe(503)
    expect(upstreamCalls.map(call => call.accountId)).toEqual(["workspace-0", "workspace-0"])
  })

  it("neither the unrestricted tier nor a warm passes a strict ChatGPT reserve, though a person who forces the seat does", async () => {
    resetCodexUsageCache()
    writePool([0, 1].map(n => account(n, { accessToken: pushedAccess(n) })))
    let used = 24
    respond = () => completed("pong", codexWindows([{ minutes: 10080, used, resetInS: 3 * 86400 }]))
    wham = (url, authorization) => url.endsWith("/wham/usage") && authorization === `Bearer ${pushedAccess(0)}` ? Response.json({ user_id: "user-0", account_id: "workspace-0", plan_type: "pro",
      rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 604_800, reset_at: Math.floor(Date.now() / 1000) + 3 * 86_400 } } }) : undefined
    const { app } = await server("follow-external")
    const [seat, other] = ["seat0-pace-0", "seat1-pace-1"]
    const observedAt = Date.now()
    const saved = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
        usageReserves: { [seat]: { seven_day: { floor: 25, ceiling: 25 }, strict: true } },
        routingLoanerTiers: { version: 1, pools: { openai: {
          observedAt, validUntil: observedAt + 120_000, profiles: [seat, other], prioritized: [], unrestricted: [seat],
        } } },
      }),
    }))
    expect(saved.status).toBe(200)
    const unrestricted = async () => {
      const response = await app.fetch(new Request("http://localhost/loaner-tiers/v1/v1/responses", {
        method: "POST", headers: { "content-type": "application/json", "x-meridian-loaner-tier": "unrestricted" },
        body: JSON.stringify({ ...LUNA, stream: false }),
      }))
      await response.text()
      return response.status
    }
    const warm = async () => (await app.fetch(new Request(`http://localhost/profiles/${seat}/warm`, { method: "POST" }))).status
    expect(await unrestricted()).toBe(200)
    expect(await warm()).toBe(200)
    used = 25
    expect(await unrestricted()).toBe(200)
    expect(await unrestricted()).toBe(503)
    expect(await warm()).toBe(429)
    expect(upstreamCalls).toHaveLength(3)
    saveSettings({ allowForcingForbiddenProfile: true })
    expect((await app.fetch(new Request("http://localhost/profiles/active", {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ profile: seat, force: true }),
    }))).status).toBe(200)
    expect(await unrestricted()).toBe(200)
  })

  it("unrestricted ChatGPT fallback passes a separately attested baseline reserve", async () => {
    writePool([account(0), account(1)])
    const { app } = await server("follow-external")
    const observedAt = Date.now()
    const [first, second] = ["seat0-pace-0", "seat1-pace-1"]
    const saved = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
        routingManagedExcludedProfiles: [second],
        routingManagedChatGptExclusionEvidence: { version: 1, observedAt, reasons: { [second]: "weekly-reserve" } },
        routingLoanerTiers: { version: 1, pools: { openai: {
          observedAt, validUntil: observedAt + 120_000, profiles: [first, second], prioritized: [first], unrestricted: [first, second],
          relievedBaselineReserveIds: [second],
        } } },
      }),
    }))
    expect(saved.status).toBe(200)
    respond = call => call.accountId === "workspace-0"
      ? Response.json({ detail: "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account." }, { status: 400 })
      : completed()
    const exact = (tier: string) => app.fetch(new Request("http://localhost/loaner-tiers/v1/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "x-meridian-loaner-tier": tier },
      body: JSON.stringify({ ...LUNA, model: "gpt-6.1-sol", stream: false }),
    }))
    expect((await exact("unrestricted")).status).toBe(200)
    expect((await exact("prioritized")).status).toBe(503)
    expect(upstreamCalls.map(call => call.accountId)).toEqual(["workspace-0", "workspace-1"])
  })

  it("reports tier_empty only while the requested ChatGPT tier has a current empty projection", async () => {
    writePool([account(0), account(1)])
    const { app } = await server("follow-external")
    const observedAt = Date.now()
    const validUntil = observedAt + 120_000
    const clock = spyOn(Date, "now").mockReturnValue(observedAt)
    const probe = async (marker: string | null = null) => {
      const response = await app.fetch(new Request("http://localhost/loaner-tiers/v1/v1/responses", {
        method: "POST", headers: { "content-type": "application/json", "x-meridian-loaner-tier": "unrestricted" },
        body: JSON.stringify({ ...LUNA, stream: false }),
      }))
      expect(response.status).toBe(503)
      expect(response.headers.get("x-meridian-loaner-tier-refusal")).toBe(marker)
      return response.json()
    }
    const error = { type: "overloaded_error", code: "loaner_tier_unavailable", message: "No currently eligible profile in the requested loaner tier",
      recovery: { kind: "wait", retry_at: null, reason: "loaner_tier" } }
    try {
      expect(await probe()).toEqual({ error })
      const updated = await app.fetch(new Request("http://localhost/settings/api/routing", {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
          routingLoanerTiers: { version: 1, pools: { openai: {
            observedAt, validUntil, profiles: ["seat0-pace-0", "seat1-pace-1"], prioritized: ["seat0-pace-0"], unrestricted: [],
          } } },
        }),
      }))
      expect(updated.status).toBe(200)
      expect(await probe("tier_empty")).toEqual({ error: { ...error, reason: "tier_empty" } })
      const upstreamBody = { error: { ...error, reason: "tier_empty" } }
      respond = () => Response.json(upstreamBody, { status: 503, headers: { "x-meridian-loaner-tier-refusal": "tier_empty" } })
      const forwarded = await app.fetch(new Request("http://localhost/loaner-tiers/v1/v1/responses", {
        method: "POST", headers: { "content-type": "application/json", "x-meridian-loaner-tier": "prioritized" },
        body: JSON.stringify({ ...LUNA, stream: false }),
      }))
      expect(forwarded.status).toBe(503)
      expect(forwarded.headers.get("x-meridian-loaner-tier-refusal")).toBeNull()
      // What the provider's body says of recovery is not Meridian's: its own reading replaces it.
      expect(await forwarded.json()).toEqual({ error: { ...upstreamBody.error, recovery: { kind: "retry", retry_at: null, reason: "upstream_error" } } })
      clock.mockReturnValue(validUntil)
      expect(await probe()).toEqual({ error })
      expect(upstreamCalls.map(call => call.accountId)).toEqual(["workspace-0"])
    } finally {
      clock.mockRestore()
    }
  })

  it("exact loaner tiers keep a model refusal and its retries inside the selected seats", async () => {
    writePool([account(0), account(1)])
    const { app } = await server("follow-external")
    const observedAt = Date.now()
    const settings = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
        routingLoanerTiers: { version: 1, pools: { openai: {
          observedAt, validUntil: observedAt + 120_000, profiles: ["seat0-pace-0", "seat1-pace-1"],
          prioritized: ["seat0-pace-0"], unrestricted: ["seat0-pace-0", "seat1-pace-1"],
        } } },
      }),
    }))
    expect(settings.status).toBe(200)
    const detail = "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account."
    respond = call => call.accountId === "workspace-0"
      ? Response.json({ detail }, { status: 400 }) : completed()
    const turn = (tier: string) => new Request("http://localhost/loaner-tiers/v1/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "x-meridian-loaner-tier": tier },
      body: JSON.stringify({ ...LUNA, model: "gpt-6.1-sol", stream: false }),
    })

    const first = await app.fetch(turn("prioritized"))
    expect(first.status).toBe(400)
    expect(await first.json()).toMatchObject({ error: { message: detail } })
    const repeated = await app.fetch(turn("prioritized"))
    expect(repeated.status).toBe(503)
    const repeatedBody = await repeated.json()
    expect(repeatedBody).toMatchObject({ error: { code: "loaner_tier_unavailable" } })
    expect(repeatedBody).not.toHaveProperty("error.reason")
    expect((await app.fetch(turn("unrestricted"))).status).toBe(200)
    expect(upstreamCalls.map(call => call.accountId)).toEqual(["workspace-0", "workspace-1"])
    expect(sdkCalls).toBe(0)
  })

  it.each([false, true])("exact loaner tier retries recheck changed evidence without certifying an empty tier (model fallback: %s)", async fallback => {
    writePool([account(0), account(1)])
    if (fallback) saveSettings({ chatgpt: { fallbackModel: "gpt-5.4" } })
    const { app } = await server("follow-external")
    const put = (body: object) => app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }))
    const observedAt = Date.now()
    const projection = {
      observedAt, validUntil: observedAt + 120_000, profiles: ["seat0-pace-0", "seat1-pace-1"],
      prioritized: ["seat0-pace-0", "seat1-pace-1"], unrestricted: [],
    }
    expect((await put({ routingLoanerTiers: { version: 1, pools: { openai: projection } } })).status).toBe(200)
    let revocation: number | undefined
    const detail = "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account."
    respond = async call => {
      if (call.accountId !== "workspace-0") return completed()
      const pools = fallback ? { openai: { ...projection, prioritized: [] } } : {}
      revocation = (await put({ routingLoanerTiers: { version: 1, pools } })).status
      return Response.json({ detail }, { status: 400 })
    }

    const response = await app.fetch(new Request("http://localhost/loaner-tiers/v1/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "x-meridian-loaner-tier": "prioritized" },
      body: JSON.stringify({ ...LUNA, model: "gpt-6.1-sol", stream: false }),
    }))
    expect(revocation).toBe(200)
    const body = await response.json()
    if (fallback) {
      expect(response.status).toBe(503)
      expect(body).toMatchObject({ error: { code: "loaner_tier_unavailable" } })
    } else {
      expect(response.status).toBe(400)
      expect(body).toMatchObject({ error: { message: detail } })
    }
    expect(body).not.toHaveProperty("error.reason")
    expect(upstreamCalls.map(call => call.accountId)).toEqual(["workspace-0"])
  })

  it("serves a GPT model from the seat's token and keeps client attribution local", async () => {
    writePool([account(0), account(1)])
    const { app } = await server("follow-external")
    const res = await app.fetch(responses(LUNA, ATTRIBUTION_HEADERS))
    expect(res.status).toBe(200)
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    expect(await res.text()).toContain('"delta":"pong"')

    expect(upstreamCalls).toHaveLength(1)
    const [call] = upstreamCalls
    expect(call!.authorization).toBe("Bearer at-0")
    expect(call!.accountId).toBe("workspace-0")
    expect(call!.meridianHeaders).toEqual([])
    const { max_output_tokens: _dropped, ...client } = LUNA
    expect(call!.body).toEqual({ ...client, store: false, include: ["reasoning.encrypted_content"] })

    const recent = await app.fetch(new Request("http://localhost/telemetry/requests?limit=1"))
    expect(recent.status).toBe(200)
    expect(await recent.json()).toMatchObject([{
      adapter: "chatgpt", requestModel: "gpt-6-luna", status: 200, isPassthrough: true,
      inputTokens: 40, cacheReadInputTokens: 10, outputTokens: 5, ...ATTRIBUTION,
    }])
  })

  it("times the turn's stages, keys the row by the caller's id and sends them as Server-Timing", async () => {
    writePool([account(0)])
    const { app } = await server("follow-external")
    const id = "0b4f9b2e-5d0c-4a8e-9f61-7a2c3d4e5f60"
    const res = await app.fetch(responses(LUNA, { "x-request-id": id }))
    expect(res.status).toBe(200)
    await res.text()
    expect(res.headers.get("x-request-id")).toBe(id)
    const timing = res.headers.get("server-timing") ?? ""
    expect(timing).toContain("meridian.account;dur=")
    expect(timing).toContain("meridian.upstream.headers;dur=")
    expect(timing).toContain("meridian-info.upstream.ttft;dur=")
    expect(timing).toContain('meridian-info.flush;desc="upstream-headers"')

    const row = telemetryStore.getRecent({ limit: 5 }).find(metric => metric.requestId === id)
    expect(row?.adapter).toBe("chatgpt")
    expect(row?.stages?.find(span => span.name === "meridian.upstream.headers")?.attempt).toBe(1)
    expect(typeof row?.upstreamTtftMs).toBe("number")
    expect(row!.totalDurationMs).toBeGreaterThanOrEqual(row!.queueWaitMs + row!.proxyOverheadMs)
  })

  it("sends the request id and stages on a refusal answered before any seat", async () => {
    const { app } = await server("follow-external")
    const res = await app.fetch(responses(LUNA, { "x-request-id": "refused-1" }))
    expect(res.ok).toBe(false)
    expect(res.headers.get("x-request-id")).toBe("refused-1")
    expect(res.headers.get("server-timing")).toContain("meridian-info.total;dur=")
  })

  it("aggregates the stream for a client that did not ask to stream", async () => {
    writePool([account(0)])
    const { app } = await server("follow-external")
    const res = await app.fetch(responses({ ...LUNA, stream: false }))
    expect(res.status).toBe(200)
    const body = await res.json() as { output: Array<{ content: Array<{ text: string }> }> }
    expect(body.output[0]!.content[0]!.text).toBe("pong")
  })

  it("keeps Claude models on Claude and refuses GPT models on the Messages surface", async () => {
    writePool([account(0)])
    const { app } = await server("follow-external")
    const claude = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 64, stream: false, messages: [{ role: "user", content: "hi" }] }),
    }))
    expect(claude.status).toBe(200)
    expect(sdkCalls).toBe(1)
    const gptOnMessages = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6-luna", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
    }))
    expect(gptOnMessages.status).toBe(404)
    expect(upstreamCalls).toHaveLength(0)
  })

  it("rejects GPT on Chat Completions without sending client attribution upstream", async () => {
    writePool([account(0)])
    const { app } = await server("follow-external")
    const res = await app.fetch(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", ...ATTRIBUTION_HEADERS },
      body: JSON.stringify({ model: LUNA.model, messages: [{ role: "user", content: "hi" }] }),
    }))
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: { type: "not_found_error" } })
    expect(upstreamCalls).toHaveLength(0)
    expect(sdkCalls).toBe(0)
  })

  it("serves an unlisted OpenAI model from ChatGPT, never from Claude", async () => {
    writePool([account(0)])
    const { app } = await server("follow-external")
    const res = await app.fetch(responses({ ...LUNA, model: "gpt-5.4-nano" }))
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('"delta":"pong"')
    expect(sdkCalls).toBe(0)
    expect(upstreamCalls.map(call => call.body.model)).toEqual(["gpt-5.4-nano"])
    const [metric] = telemetryStore.getRecent({ limit: 1 })
    expect(metric).toMatchObject({ adapter: "chatgpt", requestModel: "gpt-5.4-nano" })
  })

  it("returns a model every seat refuses in OpenAI's error shape, asking each seat once and benching none", async () => {
    writePool([account(0), account(1)])
    const detail = "The 'gpt-5.4-nano' model is not supported when using Codex with a ChatGPT account."
    respond = () => new Response(JSON.stringify({ detail }), { status: 400, headers: { "content-type": "application/json" } })
    const { app } = await server("follow-external")
    for (const stream of [false, true]) {
      const res = await app.fetch(responses({ ...LUNA, model: "gpt-5.4-nano", stream }))
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: { type: "invalid_request_error", message: detail, code: null,
        recovery: { kind: "request", retry_at: null, reason: "model_unavailable" } } })
    }
    // The second turn finds both seats sitting the model out and asks one, for the backend's own answer.
    expect(upstreamCalls.map(call => call.accountId)).toEqual(["workspace-0", "workspace-1", "workspace-0"])
    expect(sdkCalls).toBe(0)
    expect(telemetryStore.getRecent({ limit: 2 }).map(m => [m.adapter, m.status, m.error])).toEqual([
      ["chatgpt", 400, "request_refused"], ["chatgpt", 400, "request_refused"],
    ])
  })

  it("serves a model one seat's plan refuses from the next seat, and stops asking that seat for it", async () => {
    writePool([account(0), account(1)])
    respond = call => call.accountId === "workspace-0" && call.body.model === "gpt-6.1-sol"
      ? new Response(JSON.stringify({ detail: "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account." }), { status: 400, headers: { "content-type": "application/json" } })
      : completed()
    const { app } = await server("follow-external")
    const { prompt_cache_key: _conversation, ...uncached } = LUNA
    for (let turn = 0; turn < 2; turn++) {
      expect((await app.fetch(responses({ ...uncached, model: "gpt-6.1-sol", stream: false }))).status).toBe(200)
    }
    // Not benched: the seat that refused gpt-6.1-sol still leads for every other model.
    expect((await app.fetch(responses({ ...uncached, stream: false }))).status).toBe(200)
    expect(upstreamCalls.map(call => [call.accountId, call.body.model])).toEqual([
      ["workspace-0", "gpt-6.1-sol"], ["workspace-1", "gpt-6.1-sol"], ["workspace-1", "gpt-6.1-sol"], ["workspace-0", "gpt-6-luna"],
    ])
  })

  it("adds only the recovery to a refusal already in OpenAI's shape", async () => {
    writePool([account(0)])
    const error = { type: "invalid_request_error", message: "bad field", code: "unknown_parameter" }
    respond = () => new Response(JSON.stringify({ error }), { status: 400, headers: { "content-type": "application/json" } })
    const { app } = await server("follow-external")
    const res = await app.fetch(responses({ ...LUNA, stream: false }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: { ...error, recovery: { kind: "request", retry_at: null, reason: "invalid_request" } } })
  })

  it("leaves GPT names on Claude when no ChatGPT source is configured", async () => {
    writePool([account(0)])
    const { app } = await server(undefined)
    const res = await app.fetch(responses({ ...LUNA, stream: false }))
    expect(res.status).toBe(200)
    expect(sdkCalls).toBe(1)
    expect(upstreamCalls).toHaveLength(0)
  })
})

describe("ChatGPT sessions placed by room", () => {
  const SEATS = ["seat0-pace-0", "seat1-pace-1", "seat2-pace-2"]
  /** Used percent of each seat's week, as its next answer states it. */
  let used: number[] = []
  const put = (app: App, body: unknown) => app.fetch(new Request("http://localhost/settings/api/routing", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }))
  const activate = async (app: App, body: Record<string, unknown>) => {
    const res = await app.fetch(new Request("http://localhost/profiles/active", {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", "user-agent": "a-browser" }, body: JSON.stringify(body),
    }))
    return await res.json() as { success?: boolean; runningSessionsStay?: boolean }
  }
  type App = Awaited<ReturnType<typeof server>>["app"]
  const turn = async (app: App, session: string, headers: Record<string, string> = {}) => {
    const res = await app.fetch(responses({ ...LUNA, prompt_cache_key: session }, { "x-meridian-session": session, ...headers }))
    await res.text()
    return res.status === 200 ? Number(upstreamCalls.at(-1)!.accountId!.at(-1)) : res.status
  }
  /** Three Pro seats, each having stated its week once. */
  const start = async (settings: Parameters<typeof saveSettings>[0] = {}) => {
    writePool([0, 1, 2].map(n => account(n, { planType: "pro" })))
    respond = call => completed("pong", codexWindows([{ minutes: 10080, used: used[Number(call.accountId!.at(-1))]!, resetInS: 3 * 86_400 }]))
    saveSettings({ routing: "active+priority", profileOrder: SEATS, ...settings })
    const { app } = await server("follow-external")
    for (const [n, seat] of SEATS.entries()) expect(await turn(app, `first-${n}`, { "x-meridian-profile": seat })).toBe(n)
    return app
  }
  beforeEach(() => { used = [60, 20, 40] })
  afterEach(() => { saveSettings({ routing: undefined, routingStrategy: undefined, routingAccountLimits: undefined, chatGptActiveSeatPicked: undefined }) })

  it("gives a new session the seat with the most left, not the active or first one, and keeps it there while its cache is warm", async () => {
    const app = await start({ chatGptActiveSeat: "user-0__workspace-0" })
    expect(await turn(app, "a")).toBe(1)
    used = [0, 90, 40]
    await turn(app, "first-1", { "x-meridian-profile": SEATS[1]! })
    await turn(app, "first-0", { "x-meridian-profile": SEATS[0]! })
    expect(await turn(app, "a")).toBe(1)
    expect(await turn(app, "b")).toBe(0)
    const clock = Date.now
    Date.now = () => clock() + 31 * 60_000
    try { expect(await turn(app, "a")).toBe(0) } finally { Date.now = clock }
  })

  it("moves a session at once when its seat closes, to the next by room", async () => {
    const app = await start()
    expect(await turn(app, "a")).toBe(1)
    respond = call => call.accountId === "workspace-1"
      ? rateLimited(codexWindows([{ minutes: 10080, used: 100, resetInS: 3 * 86_400 }]))
      : completed("pong", codexWindows([{ minutes: 10080, used: used[Number(call.accountId!.at(-1))]!, resetInS: 3 * 86_400 }]))
    await turn(app, "a")
    expect(await turn(app, "b")).toBe(2)
  })

  it("has pushed seats read that nobody has read yet, so that the first one to answer does not collect all sessions", async () => {
    used = [50, 10, 30]
    writePool([])
    respond = call => completed("pong", codexWindows([{ minutes: 10080, used: used[Number(call.accountId!.at(-1))]!, resetInS: 3 * 86_400 }]))
    const reads: number[] = []
    const allRead = Promise.withResolvers<void>()
    wham = (url, authorization) => {
      const n = [0, 1, 2].find(seat => authorization === `Bearer ${pushedAccess(seat)}`)
      if (!url.endsWith("/wham/usage") || n === undefined) return undefined
      if (reads.push(n) === 3) allRead.resolve()
      return Response.json({ user_id: `user-${n}`, account_id: `workspace-${n}`, plan_type: "pro",
        rate_limit: { primary_window: { used_percent: used[n], limit_window_seconds: 604_800, reset_at: Math.floor(NOW / 1000) + 3 * 86_400 } } })
    }
    saveSettings({ routing: "active+priority" })
    const { app } = await server("follow-external")
    await pushSeats(app, [0, 1, 2].map(n => pushedSeat(n)))
    await turn(app, "a")
    await Promise.race([allRead.promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`read only ${reads}`)), 5_000))])
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
    expect(reads.toSorted()).toEqual([0, 1, 2])
    expect(await turn(app, "b")).toBe(1)
  })

  it("counts a reserved seat up to its reserve and a borrowed one up to its limit, after our own", async () => {
    const app = await start()
    expect((await put(app, { usageReserves: { [SEATS[1]!]: { seven_day: { floor: 25, ceiling: 25 } } } })).status).toBe(200)
    expect(await turn(app, "a")).toBe(2)
    expect((await put(app, { routingAccountLimits: { version: 1, observedAt: Date.now(), limits: { [SEATS[2]!]: { sevenDay: 0.9 } } } })).status).toBe(200)
    expect(await turn(app, "b")).toBe(0)
  })

  it("offers sessions first to the seat a person picked, until it is refused; running ones stay", async () => {
    const app = await start()
    expect(await turn(app, "a")).toBe(1)
    expect(await activate(app, { profile: SEATS[0] })).toMatchObject({ success: true, runningSessionsStay: true })
    expect([await turn(app, "a"), await turn(app, "b")]).toEqual([1, 0])
    // A supervisor's own move is no pick.
    await activate(app, { profile: SEATS[2], automatic: true })
    expect(await turn(app, "c")).toBe(1)
    await activate(app, { profile: SEATS[0] })
    respond = call => call.accountId === "workspace-0" ? rateLimited(codexWindows([{ minutes: 300, used: 100, resetInS: 60 }])) : completed()
    await turn(app, "d")
    expect(getSetting("chatGptActiveSeatPicked")).toBeUndefined()
  })

  it("goes back to one active seat for all with the setting, and in any other routing mode", async () => {
    const app = await start({ chatGptActiveSeat: "user-0__workspace-0" })
    expect(await turn(app, "a")).toBe(1)
    expect((await put(app, { routingStrategy: { chatgpt: "round-robin" } })).status).toBe(200)
    expect([await turn(app, "a"), await turn(app, "b")]).toEqual([0, 0])
    expect((await put(app, { routingStrategy: { chatgpt: "automatic" }, routing: "active" })).status).toBe(200)
    expect(await turn(app, "c")).toBe(0)
  })

  it("shows who lives where, keeps them through a rename, and sends every session to a forced seat", async () => {
    const app = await start({ allowForcingForbiddenProfile: true })
    expect(await turn(app, "a")).toBe(1)
    const view = await (await app.fetch(new Request("http://localhost/profiles/sessions"))).json() as { chatgpt: { accounts: Array<{ account: string; open: boolean; residents: Array<{ key: string }> }> } }
    expect(view.chatgpt.accounts.find(({ account: id }) => id === SEATS[1])).toMatchObject({ open: true, residents: expect.arrayContaining([expect.objectContaining({ key: "chatgpt:a" })]) })
    const renamed = await app.fetch(new Request("http://localhost/profiles/rename", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: SEATS[1], to: "renamed" }),
    }))
    expect(renamed.status).toBe(200)
    used = [0, 90, 40]
    await turn(app, "first-0", { "x-meridian-profile": SEATS[0]! })
    expect(await turn(app, "a")).toBe(1)
    saveSettings({ routingHeldProfiles: [SEATS[0]!] })
    expect((await activate(app, { profile: SEATS[0], force: true })).success).toBe(true)
    saveSettings({ routingHeldProfiles: [] })
    expect(await turn(app, "a")).toBe(0)
  })

  it("keeps in the stored routing log who switched the active profile, and when", async () => {
    const app = await start()
    const since = Date.now()
    await activate(app, { profile: SEATS[2] })
    const logs = await (await app.fetch(new Request(`http://localhost/telemetry/logs?category=routing&since=${since}`))).json() as Array<{ message: string; timestamp: number }>
    const entry = logs.find(({ message }) => message.includes("switched to"))
    expect(entry?.message).toBe(`Active ChatGPT profile switched to: ${SEATS[2]} (from ${SEATS[0]}, ua: a-browser, page: http://localhost)`)
    expect(entry!.timestamp).toBeGreaterThanOrEqual(since)
  })
})

describe("ChatGPT image generation", () => {
  const PNG_B64 = "iVBORw0KGgo="
  const image = (extra: Record<string, string> = {}) => new Response(JSON.stringify({ created: 1, data: [{ b64_json: PNG_B64 }] }), {
    status: 200, headers: { "content-type": "application/json", "set-cookie": "must-not-leak=1", ...extra },
  })
  const imagesRequest = (route: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => new Request(`http://localhost${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer any-client-key", ...headers },
    body: JSON.stringify(body),
  })
  const GENERATE = { prompt: "a lighthouse at dusk", background: "opaque", model: "gpt-image-2", quality: "auto", size: "auto" }

  it("generates an image on a seat's plan and keeps client attribution local", async () => {
    writePool([account(0), account(1)])
    respond = () => image()
    const { app } = await server("follow-external")
    const res = await app.fetch(imagesRequest("/v1/images/generations", GENERATE, ATTRIBUTION_HEADERS))
    expect(res.status).toBe(200)
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(await res.json()).toEqual({ created: 1, data: [{ b64_json: PNG_B64 }] })

    expect(upstreamCalls).toHaveLength(1)
    const [call] = upstreamCalls
    expect(call!.url).toBe(`${IMAGES_PREFIX}generations`)
    expect(call!.authorization).toBe("Bearer at-0")
    expect(call!.accountId).toBe("workspace-0")
    expect(call!.meridianHeaders).toEqual([])
    expect(call!.body).toEqual(GENERATE)
    expect(sdkCalls).toBe(0)

    const [metric] = telemetryStore.getRecent({ limit: 1 })
    expect(metric).toMatchObject({ adapter: "chatgpt", requestModel: "gpt-image-2", status: 200, mode: "non-stream", ...ATTRIBUTION })
  })

  it("sends reference images to the edits endpoint and keeps client attribution local", async () => {
    writePool([account(0)])
    respond = () => image()
    const { app } = await server("follow-external")
    const edit = { ...GENERATE, images: [{ image_url: `data:image/png;base64,${PNG_B64}` }] }
    const res = await app.fetch(imagesRequest("/v1/images/edits", edit, ATTRIBUTION_HEADERS))
    expect(res.status).toBe(200)
    expect(upstreamCalls.map(call => [call.url, call.meridianHeaders])).toEqual([[`${IMAGES_PREFIX}edits`, []]])
    expect(upstreamCalls[0]!.body).toEqual(edit)
    const [metric] = telemetryStore.getRecent({ limit: 1 })
    expect(metric).toMatchObject({ adapter: "chatgpt", requestModel: "gpt-image-2", status: 200, ...ATTRIBUTION })
  })

  it("moves an image request past a seat whose plan is spent, and benches that seat", async () => {
    writePool([account(0), account(1)])
    respond = (_call, index) => index === 0
      ? new Response(JSON.stringify({ detail: "usage limit reached" }), { status: 429, headers: { "content-type": "application/json" } })
      : image()
    const { app } = await server("follow-external")
    const res = await app.fetch(imagesRequest("/v1/images/generations", GENERATE))
    expect(res.status).toBe(200)
    expect(upstreamCalls.map(call => call.accountId)).toEqual(["workspace-0", "workspace-1"])

    upstreamCalls = []
    respond = () => image()
    expect((await app.fetch(imagesRequest("/v1/images/generations", GENERATE))).status).toBe(200)
    expect(upstreamCalls.map(call => call.accountId)).toEqual(["workspace-1"])
  })

  it("sends an image request with no model to ChatGPT, never to Claude", async () => {
    writePool([account(0)])
    respond = () => image()
    const { app } = await server("follow-external")
    const { model: _model, ...unnamed } = GENERATE
    const res = await app.fetch(imagesRequest("/v1/images/generations", unnamed))
    expect(res.status).toBe(200)
    expect(sdkCalls).toBe(0)
    expect(upstreamCalls).toHaveLength(1)
  })

  it("answers in OpenAI's shape when no ChatGPT source is configured", async () => {
    const { app } = await server(undefined)
    const res = await app.fetch(imagesRequest("/v1/images/generations", GENERATE))
    expect(res.status).toBe(404)
    const body = await res.json() as { error: { type: string; message: string } }
    expect(body.error.type).toBe("not_found_error")
    expect(body.error.message).toContain("/v1/images/generations")
    expect(sdkCalls).toBe(0)
    expect(upstreamCalls).toHaveLength(0)
  })
})

describe("ChatGPT dispatch diagnostics", () => {
  it.each([
    { endpoint: "responses", elapsed: 2_000, repeatReset: false, expectedCalls: 2, status: 200 },
    { endpoint: "responses", elapsed: 120, repeatReset: true, expectedCalls: 2, status: 502 },
    { endpoint: "responses", elapsed: 2_001, repeatReset: false, expectedCalls: 1, status: 502 },
    { endpoint: "images/generations", elapsed: 2_001, repeatReset: false, expectedCalls: 1, status: 502 },
  ])("handles a pre-header TCP reset on $endpoint at $elapsed ms (second reset: $repeatReset)", async ({ endpoint, elapsed, repeatReset, expectedCalls, status }) => {
    const calls: Array<{ port: number | undefined; authorization: string | undefined; body: string }> = []
    let warmPort: number | undefined
    let currentTime = Date.now()
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      if (warmPort === undefined) {
        warmPort = req.socket.remotePort
        res.setHeader("content-type", "text/event-stream")
        res.end(await completed().text())
        return
      }
      calls.push({ port: req.socket.remotePort, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() })
      if (calls.length === 1 || repeatReset) {
        currentTime += elapsed
        req.socket.resetAndDestroy()
      }
      else {
        res.setHeader("content-type", "text/event-stream")
        res.end(await completed().text())
      }
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    const address = upstream.address()
    if (address === null || typeof address === "string") throw new Error("Loopback server did not bind TCP")
    const url = `http://127.0.0.1:${address.port}`
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
      (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        String(input) === `${CODEX_PREFIX}responses` || String(input) === `${CODEX_PREFIX}${endpoint}`
          ? realFetch(url, init) : mockFetch(input, init),
      { preconnect: realFetch.preconnect },
    ))
    const stderr = spyOn(console, "error").mockImplementation(() => undefined)
    const clock = spyOn(Date, "now").mockImplementation(() => currentTime)
    try {
      writePool([account(0), account(1)])
      const { app } = await server("follow-external")
      const warm = await app.fetch(responses(LUNA))
      expect(warm.status).toBe(200)
      await warm.text()
      const request = endpoint === "responses" ? responses(LUNA) : new Request(`http://localhost/v1/${endpoint}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-image-2", prompt: "A lighthouse" }),
      })
      const response = await app.fetch(request)
      expect(response.status).toBe(status)
      await response.text()
      expect(calls).toHaveLength(expectedCalls)
      expect(calls[0]?.port).toBe(warmPort)
      expect(calls.map(call => call.authorization)).toEqual(Array(expectedCalls).fill("Bearer at-0"))
      const [metric] = telemetryStore.getRecent({ limit: 1 })
      expect(metric).toMatchObject({ status })
      const log = stderr.mock.calls.map(call => call.join(" ")).find(line => line.includes(` ${metric?.requestId} chatgpt `))
      if (expectedCalls === 2) {
        expect(calls[1]?.port).not.toBe(warmPort)
        expect(calls[1]?.body).toBe(calls[0]?.body)
        expect(metric?.chatGptFetchResetRetries).toBe(1)
        expect(log).toContain("fetch_reset_retries=1")
      } else {
        expect(metric?.chatGptFetchResetRetries).toBeUndefined()
        expect(log).toContain("error_code=ECONNRESET")
        expect(log).not.toContain("fetch_reset_retries=")
      }
    } finally {
      clock.mockRestore()
      fetchSpy.mockRestore()
      stderr.mockRestore()
      upstream.closeAllConnections()
      upstream.close()
    }
  })

  const message = "private-fixture-message https://example.test/?token=fixture-query-value"
  const unknownName = "PrivateFixtureError"
  const unknownCode = "PRIVATE_FIXTURE_CODE"
  const getterMessage = "private-fixture-getter-error"
  const reset = Object.assign(new Error(message), { code: "ECONNRESET" })

  const cases = [
    {
      scenario: "a socket reset arrives after the request is cancelled",
      abort: true, result: reset,
      reason: "cancelled", name: "Error", code: "ECONNRESET",
    },
    {
      scenario: "the request aborts with a generic fetch rejection",
      abort: true, result: new Error(message),
      reason: "cancelled", name: "Error", code: undefined,
    },
    {
      scenario: "fetch throws AbortError without aborting the request",
      abort: false, result: new DOMException(message, "AbortError"),
      reason: "upstream_unreachable", name: "AbortError", code: undefined,
    },
    {
      scenario: "fetch wraps a network cause",
      abort: false, result: new TypeError(message, { cause: Object.assign(new Error(message), { code: "ECONNREFUSED" }) }),
      reason: "upstream_unreachable", name: "TypeError", code: "ECONNREFUSED",
    },
    {
      scenario: "Bun fetch reports a direct network code",
      abort: false, result: Object.assign(new Error(message), { code: "ConnectionRefused" }),
      reason: "upstream_unreachable", name: "Error", code: "ConnectionRefused",
    },
    {
      scenario: "fetch rejects with unrecognized metadata",
      abort: false, result: Object.assign(new Error(message), { name: unknownName, code: unknownCode }),
      reason: "upstream_unreachable", name: undefined, code: undefined,
    },
    {
      scenario: "reading the exception metadata throws",
      abort: false,
      result: Object.defineProperty(Object.assign(new Error(message), { code: "ECONNREFUSED" }), "name", {
        get() { throw new Error(getterMessage) },
      }),
      reason: "upstream_unreachable", name: undefined, code: undefined,
    },
    {
      scenario: "a response throws during stream relabeling after fetch succeeds",
      abort: false,
      result: Object.defineProperty(new Response("fixture"), "headers", {
        get() { throw reset },
      }),
      reason: "upstream_unreachable", name: undefined, code: undefined,
    },
  ]

  for (const { scenario, abort, result, reason, name, code } of cases) {
    it(`records only safe diagnostics when ${scenario}`, async () => {
      writePool([account(0), account(1)])
      const { app } = await server("follow-external")
      const controller = new AbortController()
      respond = async () => {
        if (abort) controller.abort(new Error("private-fixture-abort-reason"))
        if (result instanceof Response) return result
        throw result
      }
      const stderr = spyOn(console, "error").mockImplementation(() => undefined)

      try {
        const response = await app.fetch(new Request(responses(LUNA), { signal: controller.signal }))
        expect(response.status).toBe(502)
        expect(upstreamCalls.map(call => [call.url, call.accountId])).toEqual([[`${CODEX_PREFIX}responses`, "workspace-0"]])
        const body = await response.text()
        if (abort) expect(body).toBe("")
        else expect(JSON.parse(body)).toMatchObject({ error: { type: "api_error", code: null } })
        const [metric] = telemetryStore.getRecent({ limit: 1 })
        expect(metric).toMatchObject({ adapter: "chatgpt", status: 502, error: reason })
        for (const key of ["errorStage", "errorName", "errorCode"]) expect(metric).not.toHaveProperty(key)
        expect(metric?.chatGptFetchResetRetries).toBeUndefined()

        const logs = stderr.mock.calls.map(call => call.join("\n"))
        const turnLogs = logs.filter(line => line.includes(` ${metric?.requestId} chatgpt `))
        expect(turnLogs).toHaveLength(1)
        const fields = [...(turnLogs[0]?.match(/\b(?:attempts|error(?:_stage|_name|_code)?)=\S+/g) ?? [])]
        expect(fields.sort()).toEqual([
          "attempts=0", `error=${reason}`, ...(result instanceof Response ? [] : ["error_stage=fetch"]),
          ...(name ? [`error_name=${name}`] : []), ...(code ? [`error_code=${code}`] : []),
        ].sort())
        const diagnostics = JSON.stringify({ body, metric, logs })
        for (const privateValue of ["private-fixture-message", "https://example.test/", "fixture-query-value", "private-fixture-abort-reason", unknownName, unknownCode, getterMessage]) {
          expect(diagnostics).not.toContain(privateValue)
        }
      } finally {
        stderr.mockRestore()
      }
    })
  }
})

describe("follow-external never refreshes and never writes", () => {
  it("answers expired tokens with an owner-must-refresh error, without a token call or a write", async () => {
    writePool([account(0, { expiresAt: NOW - 1 }), account(1, { expiresAt: NOW + 10_000 })])
    const before = snapshotPoolDir()
    const { app } = await server("follow-external")
    const res = await app.fetch(responses(LUNA))
    expect(res.status).toBe(401)
    const body = await res.json() as { error: { type: string; message: string } }
    expect(body.error.type).toBe("authentication_error")
    expect(body.error.message).toContain("never refreshes")
    expect(tokenCalls).toBe(0)
    expect(upstreamCalls).toHaveLength(0)
    expect(snapshotPoolDir()).toEqual(before)
  })

  it("fails over past a refused token without refreshing it", async () => {
    writePool([account(0), account(1)])
    const before = snapshotPoolDir()
    respond = call => call.authorization === "Bearer at-0" ? refused() : completed()
    const { app } = await server("follow-external")
    const res = await app.fetch(responses(LUNA))
    expect(res.status).toBe(200)
    expect(upstreamCalls.map(c => c.authorization)).toEqual(["Bearer at-0", "Bearer at-1"])
    expect(tokenCalls).toBe(0)
    expect(snapshotPoolDir()).toEqual(before)
  })

  it("re-reads once and retries the same seat when the owner rotated its token", async () => {
    writePool([account(0), account(1)])
    respond = (call, index) => {
      if (index > 0) return completed()
      writePool([account(0, { accessToken: "at-0-rotated-by-owner" }), account(1)])
      utimesSync(poolPath, new Date(), new Date(Date.now() + 5000))
      return refused()
    }
    const { app } = await server("follow-external")
    const res = await app.fetch(responses(LUNA))
    expect(res.status).toBe(200)
    expect(upstreamCalls.map(c => c.authorization)).toEqual(["Bearer at-0", "Bearer at-0-rotated-by-owner"])
    expect(tokenCalls).toBe(0)
  })

  it("returns the owner-must-refresh error when every seat refuses", async () => {
    writePool([account(0), account(1)])
    respond = () => refused()
    const { app } = await server("follow-external")
    const res = await app.fetch(responses(LUNA))
    expect(res.status).toBe(401)
    expect((await res.json() as { error: { message: string } }).error.message).toContain("owner must refresh")
    expect(tokenCalls).toBe(0)
  })

  it("control: owned mode DOES refresh an expired token, and the same spy sees it", async () => {
    const storePath = join(dir, "chatgpt-accounts.json")
    process.env.MERIDIAN_CHATGPT_STORE_PATH = storePath
    writeFileSync(storePath, JSON.stringify({ version: 1, accounts: [{
      accountUserId: "user-0__workspace-0", accountId: "workspace-0", email: null, refreshToken: "rt-0",
      accessToken: "at-0", expiresAt: NOW - 1, tokenRotatedAt: null, exchangeStartedAt: null,
    }] }))
    const proxy = await server("owned")
    await proxy.chatGpt!.acquire()
    try {
      const res = await proxy.app.fetch(responses(LUNA))
      expect(res.status).toBe(200)
      expect(tokenCalls).toBe(1)
      expect(upstreamCalls[0]!.authorization).toBe("Bearer at-refreshed")
    } finally {
      proxy.chatGpt!.release()
    }
  })
})

describe("plugins never touch ChatGPT requests", () => {
  function writeMarkerPlugin() {
    const marker = join(dir, "plugin-ran")
    const path = join(dir, "marker-plugin.mjs")
    writeFileSync(path, `
      import { appendFileSync } from "node:fs"
      export default {
        name: "marker", version: "1.0.0", description: "records every hook call",
        onRequest(ctx) { appendFileSync(${JSON.stringify(marker)}, "onRequest\\n"); return { ...ctx, systemContext: "[SCRUBBED] " + (ctx.systemContext || "") } },
        onResponse(ctx) { appendFileSync(${JSON.stringify(marker)}, "onResponse\\n"); return ctx },
      }
    `)
    return { path, marker }
  }

  it("runs no request plugin for an opencode client on the ChatGPT path", async () => {
    writePool([account(0)])
    const plugin = writeMarkerPlugin()
    const { app } = await server("follow-external", plugin.path)
    const res = await app.fetch(responses(LUNA, { "user-agent": "opencode/1.18.32", "x-opencode-session": "s1" }))
    expect(res.status).toBe(200)
    await res.text()
    expect(existsSync(plugin.marker)).toBe(false)
    expect(upstreamCalls[0]!.body.input).toEqual(LUNA.input)
  })

  it("control: the same plugin does run on the Claude path", async () => {
    writePool([account(0)])
    const plugin = writeMarkerPlugin()
    const { app } = await server("follow-external", plugin.path)
    const res = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json", "user-agent": "opencode/1.18.32" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 64, stream: false, system: "sys", messages: [{ role: "user", content: "hi" }] }),
    }))
    expect(res.status).toBe(200)
    expect(readFileSync(plugin.marker, "utf8")).toContain("onRequest")
  })
})

describe("/providers", () => {
  it("lists no ChatGPT provider on an instance that does not serve it", async () => {
    const { app } = await server("off")
    const data = await (await app.fetch(new Request("http://localhost/providers/status"))).json() as { providers: Array<{ id: string }> }
    expect(data.providers.map(p => p.id)).toEqual(["claude", "antigravity"])
  })

  it("shows ChatGPT seats and their state without exposing any token", async () => {
    writePool([account(0), account(1, { enabled: false })])
    const { app } = await server("follow-external")
    await (await app.fetch(responses(LUNA))).text()
    const res = await app.fetch(new Request("http://localhost/providers/status"))
    const text = await res.text()
    const data = JSON.parse(text) as { providers: Array<{ id: string; enabled: boolean; activity?: { requests: number }; accounts: Array<{ id: string; label?: string; error?: string }> }> }
    const chatgpt = data.providers.find(p => p.id === "chatgpt")!
    expect(chatgpt.enabled).toBe(true)
    expect(chatgpt.activity?.requests).toBe(1)
    expect(chatgpt.accounts.map(a => [a.id, a.label, a.error ?? null])).toEqual([
      ["user-0__workspace-0", "seat0@example.test · id:pace-0", null],
      ["user-1__workspace-1", "seat1@example.test · id:pace-1", "Disabled by its credential owner."],
    ])
    expect(text).not.toMatch(/at-0|at-1|rt-0|rt-1/)
    const view = await (await app.fetch(new Request("http://localhost/providers/view?provider=chatgpt"))).text()
    expect(view).toContain("OpenAI subscription")
  })

  it("tells apart one person's seats in different workspaces, on the page and in telemetry", async () => {
    const sameEmail = { email: "shared@example.test" }
    writePool([
      account(0, { ...sameEmail, accountId: "ws-aaaaaa", accountUserId: "user-shared__ws-aaaaaa", accessToken: "at-a" }),
      account(1, { ...sameEmail, accountId: "ws-bbbbbb", accountUserId: "user-shared__ws-bbbbbb", accessToken: "at-b" }),
    ])
    respond = call => call.authorization === "Bearer at-a" ? refused() : completed()
    const { app } = await server("follow-external")
    await (await app.fetch(responses(LUNA))).text()

    const text = await (await app.fetch(new Request("http://localhost/providers/status"))).text()
    const chatgpt = (JSON.parse(text) as { providers: Array<{ id: string; accounts: Array<{ id: string; label?: string }> }> })
      .providers.find(p => p.id === "chatgpt")!
    expect(chatgpt.accounts.map(a => a.id)).toEqual(["user-shared__ws-aaaaaa", "user-shared__ws-bbbbbb"])
    expect(chatgpt.accounts.map(a => a.label)).toEqual(["shared@example.test · id:aaaaaa", "shared@example.test · id:bbbbbb"])
    expect(text).not.toMatch(/at-a|at-b|rt-0|rt-1/)

    const view = await (await app.fetch(new Request("http://localhost/providers/view?provider=chatgpt"))).text()
    expect(view).toContain("shared@example.test · id:aaaaaa")
    expect(view).toContain("shared@example.test · id:bbbbbb")

    const [metric] = telemetryStore.getRecent({ limit: 1 })
    expect(metric!.profileId).toBe("shared-bbbbbb")
  })
})

describe("offered models follow the backend's catalog", () => {
  const catalogBody = {
    models: [
      { slug: "gpt-6-luna", visibility: "list", display_name: "GPT-6-Luna", context_window: 272000, available_in_plans: ["pro"] },
      { slug: "gpt-daybreak-red-latest", visibility: "hide", available_in_plans: ["pro"] },
      { slug: "gpt-team-only", visibility: "list", available_in_plans: ["team"] },
    ],
  }
  const openAiIds = async (app: { fetch: (request: Request) => Response | Promise<Response> }) => {
    const res = await app.fetch(new Request("http://localhost/v1/models"))
    expect(res.status).toBe(200)
    const body = await res.json() as { data: Array<{ id: string; owned_by: string; context_window: number }> }
    expect(body.data.some(model => model.owned_by === "anthropic")).toBe(true)
    return body.data.filter(model => model.owned_by === "openai")
  }
  const providerModels = async (app: { fetch: (request: Request) => Response | Promise<Response> }) => {
    const data = await (await app.fetch(new Request("http://localhost/providers/status"))).json() as { providers: Array<{ id: string; models: string[]; capabilities?: Array<{ name: string; status: string }> }> }
    return data.providers.find(p => p.id === "chatgpt")!
  }

  it("offers the listed models of the seats' plans on /v1/models and /providers, and still routes the rest", async () => {
    writePool([account(0, { planType: "pro" })])
    catalog = () => new Response(JSON.stringify(catalogBody), { status: 200, headers: { "content-type": "application/json" } })
    const { app } = await server("follow-external")
    const offered = await openAiIds(app)
    expect(offered.map(model => [model.id, model.context_window])).toEqual([["gpt-6-luna", 272000]])
    expect(catalogCalls).toEqual([{ authorization: "Bearer at-0" }])
    const provider = await providerModels(app)
    expect(provider.models).toEqual(["gpt-6-luna"])
    expect(provider.capabilities?.find(row => row.name === "Models")?.status).toBe("catalog")

    const res = await app.fetch(responses({ ...LUNA, model: "gpt-team-only" }))
    expect(res.status).toBe(200)
    expect(upstreamCalls.map(call => call.body.model)).toEqual(["gpt-team-only"])
    expect(sdkCalls).toBe(0)
  })

  it("offers the built-in list while the catalog cannot be read", async () => {
    writePool([account(0, { planType: "pro" })])
    const { app } = await server("follow-external")
    expect((await openAiIds(app)).map(model => model.id)).toEqual([...CHATGPT_MODELS])
    expect((await providerModels(app)).capabilities?.find(row => row.name === "Models")?.status).toBe("built-in")
  })

  it("offers no ChatGPT model when the gateway is off", async () => {
    writePool([account(0)])
    const { app } = await server("off")
    expect(await openAiIds(app)).toEqual([])
    expect(catalogCalls).toEqual([])
  })

  it("control: owned mode never refreshes a token near expiry to read the catalog", async () => {
    const storePath = join(dir, "chatgpt-accounts.json")
    process.env.MERIDIAN_CHATGPT_STORE_PATH = storePath
    writeFileSync(storePath, JSON.stringify({ version: 1, accounts: [{
      accountUserId: "user-0__workspace-0", accountId: "workspace-0", email: null, refreshToken: "rt-0",
      accessToken: "at-0", expiresAt: Date.now() + 60_000, tokenRotatedAt: null, exchangeStartedAt: null,
    }] }))
    catalog = () => new Response(JSON.stringify(catalogBody), { status: 200, headers: { "content-type": "application/json" } })
    const proxy = await server("owned")
    await proxy.chatGpt!.acquire()
    try {
      expect((await openAiIds(proxy.app)).map(model => model.id)).toEqual([...CHATGPT_MODELS])
      expect(tokenCalls).toBe(0)
      expect(catalogCalls).toEqual([])
      const res = await proxy.app.fetch(responses(LUNA))
      expect(res.status).toBe(200)
      expect(tokenCalls).toBe(1)
    } finally {
      proxy.chatGpt!.release()
    }
  })
})

describe("ChatGPT seats on the profile surface", () => {

  type ListBody = { profiles: Array<Record<string, unknown>>; activeProfile: string | null; activeProfiles?: { claude: string | null; chatgpt: string | null } }
  type QuotaBody = { profiles: Array<{ id: string; type: string; isActive: boolean; windows: Array<{ type: string; utilization: number | null; resetsAt: number | null }>; windowsReported: string[] | null; windowSource: string | null; error: string | null; spent: unknown }>; activeProfile: string | null; activeProfiles?: { chatgpt: string | null } }
  type App = { fetch: (r: Request) => Response | Promise<Response> }
  const get = async <T>(app: App, path: string) => {
    const res = await app.fetch(new Request(`http://localhost${path}`))
    const text = await res.text()
    expect(text).not.toMatch(/"at-\d|"rt-\d/)
    return JSON.parse(text) as T
  }
  const post = (app: App, path: string, body?: unknown) =>
    app.fetch(new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }))
  it("lists each seat as a chatgpt profile with its plan weight, and no dead default", async () => {
    writePool([account(0, { planType: "pro" }), account(1, { planType: "self_serve_business_prolite" }), account(2, { expiresAt: NOW - 1 })])
    const { app } = await server("follow-external")
    const list = await get<ListBody>(app, "/profiles/list")
    expect(list.profiles.map(p => [p.id, p.type, p.provider, p.allowanceWeight, p.loginState, p.loggedIn, p.isActive])).toEqual([
      ["seat0-pace-0", "chatgpt", "chatgpt", 20, "authenticated", true, true],
      ["seat1-pace-1", "chatgpt", "chatgpt", 5, "authenticated", true, false],
      ["seat2-pace-2", "chatgpt", "chatgpt", null, "unverified", null, false],
    ])
    expect(list.profiles[0]).toMatchObject({ subscriptionType: "pro", planLabel: "Personal Pro", seat: "user-0__workspace-0", label: "seat0@example.test · id:pace-0" })
    expect(list.activeProfile).toBe("seat0-pace-0")
    expect(list.activeProfiles).toEqual({ claude: null, chatgpt: "seat0-pace-0" })

    const quota = await get<QuotaBody>(app, "/v1/usage/quota/all")
    expect(quota.profiles.map(p => [p.id, p.type, p.windowsReported, p.error])).toEqual([
      ["seat0-pace-0", "chatgpt", null, "invalid_token"],
      ["seat1-pace-1", "chatgpt", null, "invalid_token"],
      ["seat2-pace-2", "chatgpt", null, "token_expired"],
    ])
    expect(quota.activeProfile).toBe("seat0-pace-0")
  })

  it("reports the windows each seat's backend states: weekly-only has no five_hour, a cold window has no reset", async () => {
    writePool([account(0), account(1)])
    respond = call => call.accountId === "workspace-0"
      ? completed("pong", codexWindows([{ minutes: 10080, used: 67, resetInS: 3 * 86400 }]))
      : completed("pong", codexWindows([{ minutes: 300, used: 0, resetInS: 18000 }, { minutes: 10080, used: 37, resetInS: 5 * 86400 }]))
    const { app } = await server("follow-external")
    await (await app.fetch(responses(LUNA, { "x-meridian-profile": "seat0-pace-0" }))).text()
    await (await app.fetch(responses(LUNA, { "x-meridian-profile": "seat1-pace-1" }))).text()
    expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-0", "workspace-1"])

    const quota = await get<QuotaBody>(app, "/v1/usage/quota/all")
    const [weekly, both] = quota.profiles
    expect(weekly!.windowsReported).toEqual(["seven_day"])
    expect(weekly!.windows.map(w => w.type)).toEqual(["seven_day"])
    expect(weekly!.windows[0]!.utilization).toBe(0.67)
    expect(weekly!.windows[0]!.resetsAt).toBeGreaterThan(Date.now())
    expect(weekly!.windowSource).toBe("headers")
    expect(weekly!.error).toBeNull()
    expect(both!.windowsReported).toEqual(["five_hour", "seven_day"])
    expect(both!.windows[0]).toEqual({ type: "five_hour", utilization: 0, resetsAt: null })
    expect(both!.windows[1]!.utilization).toBe(0.37)
  })

  it("routes unpinned turns to the active seat, refuses an excluded one, persists the pointer", async () => {
    writePool([account(0), account(1), account(2)])
    const { app } = await server("follow-external")
    const switched = await post(app, "/profiles/active", { profile: "seat1-pace-1" })
    expect(switched.status).toBe(200)
    expect(await switched.json()).toEqual({ success: true, activeProfile: "seat1-pace-1", provider: "chatgpt" })
    await (await app.fetch(responses(LUNA))).text()
    expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-1"])
    expect((await get<ListBody>(app, "/profiles/list")).activeProfile).toBe("seat1-pace-1")

    // The raw seat id is accepted too, and the pointer survives a new instance.
    expect((await post(app, "/profiles/active", { profile: "user-2__workspace-2" })).status).toBe(200)
    const { app: restarted } = await server("follow-external")
    expect((await get<QuotaBody>(restarted, "/v1/usage/quota/all")).activeProfiles?.chatgpt).toBe("seat2-pace-2")

    saveSettings({ routingManagedExcludedProfiles: ["seat0-pace-0"] })
    expect((await post(app, "/profiles/active", { profile: "seat0-pace-0" })).status).toBe(409)
    expect((await post(app, "/profiles/active", { profile: "nobody" })).status).toBe(400)
    // The supervisor's list keeps the seat out of unpinned work only; a pin is the user choosing it.
    const pinned = await app.fetch(responses(LUNA, { "x-meridian-profile": "seat0-pace-0" }))
    expect(pinned.status).toBe(200)
    await pinned.text()
    expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-1", "workspace-0"])

    saveSettings({ routingManagedExcludedProfiles: [], routingExcludedProfiles: ["seat0-pace-0"] })
    const refused = await app.fetch(responses(LUNA, { "x-meridian-profile": "seat0-pace-0" }))
    expect(refused.status).toBe(409)
    expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-1", "workspace-0"])

    // A held seat is refused as held, not as excluded, so a supervisor can tell them apart.
    saveSettings({ routingManagedExcludedProfiles: [], routingHeldProfiles: ["seat1-pace-1"] })
    const held = await post(app, "/profiles/active", { profile: "seat1-pace-1" })
    expect(held.status).toBe(409)
    expect(((await held.json()) as { error: { type: string } }).error.type).toBe("profile_held")
  })

  describe("forcing a seat a supervisor keeps out", () => {
    type Refusal = { kind: string; profile: string; reason: string; forceable: boolean; forceAllowed: boolean; forced?: { profile: string } }
    type Reply = { success?: boolean; activeProfile?: string; provider?: string; code?: string; refusal?: Refusal; forced?: { profile: string; seat: string; forcedAt: number; until: number } }
    type Forced = { profile: string; seat: string; forcedAt: number; until: number } | null
    const activate = async (app: App, body: Record<string, unknown>) => {
      const res = await post(app, "/profiles/active", body)
      return { status: res.status, body: await res.json() as Reply }
    }
    const routing = (app: App) => get<{ forcedActiveProfile: Forced; forcedActiveChatGptProfile: Forced; capabilities: string[] }>(app, "/settings/api/routing")
    const unpinnedSeat = async (app: App) => {
      upstreamCalls = []
      await (await app.fetch(responses(LUNA))).text()
      return upstreamCalls.map(c => c.accountId)
    }
    const FLEET_REASON = "Vibeterm's fleet policy: its weekly window is spent"

    it("forces it on the same terms as a Claude profile, and keeps ordinary work off it", async () => {
      writePool([account(0), account(1)])
      saveSettings({ chatGptActiveSeat: "user-1__workspace-1", routingManagedExcludedProfiles: ["seat0-pace-0"], routingManagedReasons: { "seat0-pace-0": FLEET_REASON } })
      const { app } = await server("follow-external")
      expect(await unpinnedSeat(app)).toEqual(["workspace-1"])

      const refused = await activate(app, { profile: "seat0-pace-0" })
      expect(refused.status).toBe(409)
      expect(refused.body.refusal).toMatchObject({ kind: "managed_excluded", profile: "seat0-pace-0", forceable: true, forceAllowed: false, reason: FLEET_REASON })
      expect((await activate(app, { profile: "seat0-pace-0", force: true })).body.code).toBe("force_disabled")

      saveSettings({ allowForcingForbiddenProfile: true })
      expect((await activate(app, { profile: "seat0-pace-0" })).body.refusal).toMatchObject({ forceable: true, forceAllowed: true })
      const forced = await activate(app, { profile: "seat0-pace-0", force: true })
      expect(forced.status).toBe(200)
      expect(forced.body).toMatchObject({ success: true, activeProfile: "seat0-pace-0", provider: "chatgpt", forced: { profile: "seat0-pace-0", seat: "user-0__workspace-0" } })
      expect(forced.body.forced!.until - forced.body.forced!.forcedAt).toBe(5 * 3_600_000)

      const settings = await routing(app)
      expect(settings.forcedActiveChatGptProfile).toEqual(forced.body.forced!)
      expect(settings.forcedActiveProfile).toBeNull()
      expect(settings.capabilities).toContain("forced-active-chatgpt-profile")
      const list = await get<ListBody & { forcedActiveChatGptProfile: Forced }>(app, "/profiles/list")
      expect(list.forcedActiveChatGptProfile).toEqual(forced.body.forced!)
      expect(list.profiles.find(p => p.id === "seat0-pace-0")?.forced).toEqual({ forcedAt: forced.body.forced!.forcedAt, until: forced.body.forced!.until })
      expect(list.profiles.find(p => p.id === "seat1-pace-1")?.forced).toBeNull()
      expect(list.activeProfiles?.chatgpt).toBe("seat0-pace-0")
      expect(await unpinnedSeat(app)).toEqual(["workspace-1"])

      // Moving off it takes releasing the force, as for a Claude profile.
      const away = await activate(app, { profile: "seat1-pace-1" })
      expect(away.status).toBe(409)
      expect(away.body).toMatchObject({ code: "profile_forced", refusal: { kind: "forced_elsewhere", forced: { profile: "seat0-pace-0" } } })

      const released = await post(app, "/profiles/forced/release", { profile: "seat0-pace-0" })
      expect(await released.json()).toMatchObject({ success: true, released: "seat0-pace-0" })
      expect((await routing(app)).forcedActiveChatGptProfile).toBeNull()
      expect(await unpinnedSeat(app)).toEqual(["workspace-1"])
    })

    it("sends unrestricted work to the forced seat first and leaves prioritized work alone", async () => {
      writePool([account(0), account(1)])
      saveSettings({ allowForcingForbiddenProfile: true, chatGptActiveSeat: "user-1__workspace-1", routingManagedExcludedProfiles: ["seat0-pace-0"] })
      const { app } = await server("follow-external")
      expect((await activate(app, { profile: "seat0-pace-0", force: true })).status).toBe(200)
      const exactSeat = async (tier: string) => {
        upstreamCalls = []
        const res = await app.fetch(new Request("http://localhost/loaner-tiers/v1/v1/responses", {
          method: "POST", headers: { "content-type": "application/json", "x-meridian-loaner-tier": tier },
          body: JSON.stringify({ ...LUNA, stream: false }),
        }))
        await res.text()
        return [res.status, ...upstreamCalls.map(call => call.accountId)]
      }
      // Without a published tier the forced seat is all unrestricted work may use.
      expect(await exactSeat("unrestricted")).toEqual([200, "workspace-0"])
      expect(await exactSeat("prioritized")).toEqual([503])

      const observedAt = Date.now()
      const saved = await app.fetch(new Request("http://localhost/settings/api/routing", {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
          routingLoanerTiers: { version: 1, pools: { openai: {
            observedAt, validUntil: observedAt + 120_000, profiles: ["seat0-pace-0", "seat1-pace-1"], prioritized: ["seat1-pace-1"], unrestricted: ["seat1-pace-1"],
          } } },
        }),
      }))
      expect(saved.status).toBe(200)
      expect(await exactSeat("unrestricted")).toEqual([200, "workspace-0"])
      expect(await exactSeat("prioritized")).toEqual([200, "workspace-1"])
    })

    it("forces past a hold too, for unrestricted work only", async () => {
      writePool([account(0), account(1)])
      saveSettings({ allowForcingForbiddenProfile: true, chatGptActiveSeat: "user-1__workspace-1", routingHeldProfiles: ["seat0-pace-0"] })
      const { app } = await server("follow-external")
      expect((await activate(app, { profile: "seat0-pace-0" })).body.refusal).toMatchObject({ kind: "held", forceAllowed: true })
      expect((await activate(app, { profile: "seat0-pace-0", force: true })).status).toBe(200)
      expect(await unpinnedSeat(app)).toEqual(["workspace-1"])
      expect((await get<ListBody>(app, "/profiles/list")).activeProfiles?.chatgpt).toBe("seat0-pace-0")
      upstreamCalls = []
      await (await app.fetch(new Request("http://localhost/loaner-tiers/v1/v1/responses", {
        method: "POST", headers: { "content-type": "application/json", "x-meridian-loaner-tier": "unrestricted" },
        body: JSON.stringify({ ...LUNA, stream: false }),
      }))).text()
      expect(upstreamCalls.map(call => call.accountId)).toEqual(["workspace-0"])
    })

    it("never forces past the user's own exclusion", async () => {
      writePool([account(0), account(1)])
      saveSettings({ allowForcingForbiddenProfile: true, routingExcludedProfiles: ["seat0-pace-0"] })
      const { app } = await server("follow-external")
      const own = await activate(app, { profile: "seat0-pace-0", force: true })
      expect(own.status).toBe(409)
      expect(own.body.refusal).toMatchObject({ kind: "excluded", forceable: false })
      expect((await routing(app)).forcedActiveChatGptProfile).toBeNull()
    })

    it("ends when forcing is turned off, and leaves a Claude force alone", async () => {
      writePool([account(0), account(1)])
      saveSettings({ allowForcingForbiddenProfile: true, chatGptActiveSeat: "user-1__workspace-1", routingManagedExcludedProfiles: ["seat0-pace-0"] })
      const { app } = await server("follow-external")
      expect((await activate(app, { profile: "seat0-pace-0", force: true })).status).toBe(200)
      const off = await app.fetch(new Request("http://localhost/settings/api/routing", {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ allowForcingForbiddenProfile: false }),
      }))
      expect(off.status).toBe(200)
      expect((await routing(app)).forcedActiveChatGptProfile).toBeNull()
      expect(await unpinnedSeat(app)).toEqual(["workspace-1"])
    })

    it("is not in effect once the pointer has left the seat or the force has run out", async () => {
      writePool([account(0), account(1)])
      const now = Date.now()
      saveSettings({
        allowForcingForbiddenProfile: true, chatGptActiveSeat: "user-1__workspace-1", routingManagedExcludedProfiles: ["seat0-pace-0"],
        forcedActiveChatGptProfile: { profile: "seat0-pace-0", seat: "user-0__workspace-0", forcedAt: now, until: now + 3_600_000 },
      })
      const { app } = await server("follow-external")
      expect((await routing(app)).forcedActiveChatGptProfile).toBeNull()
      expect(await unpinnedSeat(app)).toEqual(["workspace-1"])

      saveSettings({ chatGptActiveSeat: "user-0__workspace-0", forcedActiveChatGptProfile: { profile: "seat0-pace-0", seat: "user-0__workspace-0", forcedAt: now - 2, until: now - 1 } })
      expect((await routing(app)).forcedActiveChatGptProfile).toBeNull()
      expect(await unpinnedSeat(app)).toEqual(["workspace-1"])
    })
  })

  it("never serves unpinned work from an excluded seat, even when the others refuse", async () => {
    writePool([account(0), account(1)])
    saveSettings({ routingExcludedProfiles: ["seat0-pace-0"] })
    respond = () => rateLimited(codexWindows([{ minutes: 10080, used: 100, resetInS: 86400 }]))
    const { app } = await server("follow-external")
    const res = await app.fetch(responses(LUNA))
    expect(res.status).toBe(429)
    expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-1"])
  })

  it("warms a seat with the smallest real request, on that seat only, without refreshing or writing", async () => {
    writePool([account(0), account(1)])
    saveSettings({ routingManagedExcludedProfiles: ["seat1-pace-1"] })
    const before = snapshotPoolDir()
    const { app } = await server("follow-external")
    const res = await app.fetch(new Request("http://localhost/profiles/seat1-pace-1/warm", {
      method: "POST", headers: ATTRIBUTION_HEADERS,
    }))
    expect(res.status).toBe(200)
    await res.text()
    expect(upstreamCalls).toHaveLength(1)
    expect(upstreamCalls[0]!.authorization).toBe("Bearer at-1")
    expect(upstreamCalls[0]!.body).toMatchObject({ model: "gpt-6-luna", store: false, reasoning: { effort: "low" } })
    expect(upstreamCalls[0]!.body).not.toHaveProperty("max_output_tokens")
    const [warm] = telemetryStore.getRecent({ limit: 1 })
    expect(warm).toMatchObject({ adapter: "chatgpt", requestSource: "warm", profileId: "seat1-pace-1", client: { name: "meridian" }, purpose: "warm" })
    expect(warm?.clientSessionId).toBeUndefined()
    expect(tokenCalls).toBe(0)
    expect(snapshotPoolDir()).toEqual(before)
    expect((await post(app, "/profiles/nobody/warm")).status).toBe(404)
  })

  it("falls back to the next warm model when the seat refuses the first as a request", async () => {
    writePool([account(0)])
    respond = call => call.body.model === "gpt-6-luna"
      ? new Response(JSON.stringify({ detail: "The 'gpt-6-luna' model is not supported" }), { status: 400, headers: { "content-type": "application/json" } })
      : completed()
    const { app } = await server("follow-external")
    const res = await post(app, "/profiles/seat0-pace-0/warm")
    expect(res.status).toBe(200)
    expect(upstreamCalls.map(c => c.body.model)).toEqual(["gpt-6-luna", "gpt-5.6-luna"])
  })

  it("publishes refusals, failovers and pool exhaustion to the events ring and spent", async () => {
    writePool([account(0), account(1)])
    const before = snapshotPoolDir()
    respond = call => call.accountId === "workspace-0"
      ? rateLimited(codexWindows([{ minutes: 300, used: 40, resetInS: 3600 }, { minutes: 10080, used: 100, resetInS: 2 * 86400 }]))
      : completed()
    const { app } = await server("follow-external")
    expect((await app.fetch(responses(LUNA))).status).toBe(200)

    type Events = { events: Array<{ kind: string; profile: string; servedBy: string | null; reason: string; provider?: string; until: number | null; limit: { bucket: string | null; source: string; reported: boolean } | null }>; nextSince: number }
    const page = await get<Events>(app, "/profiles/events?since=0")
    expect(page.events.map(e => [e.kind, e.profile, e.servedBy, e.reason, e.provider])).toEqual([
      ["refused", "seat0-pace-0", null, "rate_limit_error", "chatgpt"],
      ["failover", "seat0-pace-0", "seat1-pace-1", "rate_limit_error", "chatgpt"],
    ])
    expect(page.events[0]!.limit).toMatchObject({ bucket: "seven_day", source: "response_headers", reported: true })
    expect(page.events[0]!.until).toBeGreaterThan(Date.now() + 86400_000)
    const quota = await get<QuotaBody>(app, "/v1/usage/quota/all")
    expect(quota.profiles.find(p => p.id === "seat0-pace-0")!.spent).toMatchObject({ profileId: "seat0-pace-0" })

    respond = () => refused()
    await (await app.fetch(responses(LUNA, { "x-meridian-profile": "seat1-pace-1" }))).text()
    const next = await get<Events>(app, `/profiles/events?since=${page.nextSince}`)
    expect(next.events.map(e => [e.kind, e.profile, e.reason])).toEqual([
      ["refused", "seat1-pace-1", "authentication_error"],
      ["pool_exhausted", "seat1-pace-1", "authentication_error"],
    ])
    expect(tokenCalls).toBe(0)
    expect(snapshotPoolDir()).toEqual(before)
  })

  /** An access token shaped like the real one, so the usage reader will use it. */
  const seatToken = (n: number, expSeconds = Math.floor(NOW / 1000) + 3600) => {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
    return `${part({ alg: "RS256" })}.${part({
      exp: expSeconds,
      "https://api.openai.com/auth": {
        chatgpt_account_id: `workspace-${n}`, chatgpt_account_user_id: `user-${n}__workspace-${n}`,
        chatgpt_user_id: `user-${n}`, chatgpt_plan_type: "pro",
      },
    })}.sig`
  }

  it("states each seat's banked resets and workspace from what oc-codex-multi-auth reads, never refreshing a token to read them", async () => {
    resetCodexUsageCache()
    const live = seatToken(0)
    const expired = seatToken(1, Math.floor(NOW / 1000) - 60)
    writePool([account(0, { accessToken: live, planType: "pro" }), account(1, { accessToken: expired, expiresAt: NOW - 60_000 })])
    const soon = NOW + 3 * 86_400_000 + 3_600_000
    const later = NOW + 11 * 86_400_000 + 3_600_000
    wham = (url, authorization) => {
      if (authorization !== `Bearer ${live}`) return new Response("{}", { status: 401 })
      if (url.endsWith("/wham/usage")) {
        return Response.json({
          user_id: "user-0", account_id: "workspace-0", email: "seat0@example.test", plan_type: "pro",
          rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 604_800, reset_at: Math.floor(NOW / 1000) + 3 * 86_400 }, secondary_window: null },
          rate_limit_reset_credits: { available_count: 2, applicable_available_count: 0 },
        })
      }
      if (url.endsWith("/wham/accounts/check")) {
        return Response.json({ accounts: [{ id: "workspace-0", structure: "workspace", name: "Acme Workspace" }] })
      }
      if (url.endsWith("/wham/rate-limit-reset-credits")) {
        return Response.json({
          available_count: 2,
          credits: [
            { id: "c-later", status: "available", expires_at: new Date(later).toISOString() },
            { id: "c-spent", status: "redeemed", expires_at: new Date(soon).toISOString() },
            { id: "c-soon", status: "available", expires_at: new Date(soon).toISOString() },
          ],
        })
      }
      return undefined
    }
    const before = snapshotPoolDir()
    const { app } = await server("follow-external")
    await get<QuotaBody>(app, "/v1/usage/quota/all")
    const list = await get<ListBody>(app, "/profiles/list")
    expect(JSON.stringify(list)).not.toContain(live)
    expect(JSON.stringify(list)).not.toContain(expired)
    expect(list.profiles[0]).toMatchObject({ id: "seat0-pace-0", loggedIn: true, tokenState: "ok", organizationName: "Acme Workspace", resets: { available: 2, expiresAt: [soon, later] } })
    // No valid token, so nothing was asked: the card says "unknown".
    expect(list.profiles[1]).toMatchObject({ id: "seat1-pace-1", loginState: "unverified", loggedIn: null, tokenState: "expired", organizationName: null, resets: null })
    expect(whamCalls.map(c => c.url.slice(WHAM_PREFIX.length)).sort()).toEqual(["accounts/check", "rate-limit-reset-credits", "usage"])
    expect(whamCalls.every(c => c.method === "GET" && c.authorization === `Bearer ${live}`)).toBe(true)
    expect(tokenCalls).toBe(0)
    expect(snapshotPoolDir()).toEqual(before)
  })

  const stampedSeatWithCredits = () => {
    resetCodexUsageCache()
    const live = seatToken(0)
    writePool([account(0, { accessToken: live, quotaExhaustedUntil: NOW + 3 * 86_400_000 })])
    wham = (url) => url.endsWith("/wham/usage") ? Response.json({
      user_id: "user-0", account_id: "workspace-0", email: "seat0@example.test", plan_type: "pro",
      rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 100, limit_window_seconds: 604_800, reset_at: Math.floor(NOW / 1000) + 3 * 86_400 }, secondary_window: null },
      credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: "62500" },
    }) : undefined
    return live
  }

  function refusalCatalog(model = LUNA.model, effort = "low") {
    catalog = () => Response.json({ models: [{
      slug: model, visibility: "list", available_in_plans: ["pro"],
      supported_reasoning_levels: [{ effort }],
    }] })
  }

  const refusalCases = [
    { name: "fresh quota", marker: "1", status: 429, upstream: 0 },
    { name: "Sol xhigh", model: "gpt-6.2-sol", effort: "xhigh", marker: "1", status: 429, upstream: 0 },
    { name: "Sol max", model: "gpt-6.2-sol", effort: "max", marker: "1", status: 429, upstream: 0 },
    { name: "Astra high", model: "gpt-6.2-astra", effort: "high", marker: "1", status: 429, upstream: 0 },
    { name: "Terra high", model: "gpt-6.1-terra", effort: "high", marker: "1", status: 429, upstream: 0 },
    { name: "Luna Fast low", model: "gpt-6-luna-fast", effort: "low", marker: "1", status: 429, upstream: 0 },
    { name: "managed weekly reserve", marker: "1", status: 429, upstream: 0, managed: "fresh" },
    { name: "stale managed proof", marker: "1", status: 429, upstream: 0, managed: "stale", reason: "managed_pool_blocked" },
    { name: "partial managed proof", marker: "1", status: 429, upstream: 0, managed: "partial", reason: "managed_pool_blocked" },
    { name: "mixed managed reasons", marker: "1", status: 429, upstream: 0, managed: "mixed" },
    { name: "managed label with unknown usage", marker: "1", status: 429, upstream: 0, managed: "unknown" },
    { name: "revoked managed proof cannot replay", marker: "1", status: 429, upstream: 0, managed: "revoked", reason: "managed_pool_blocked" },
    { name: "a paid credit lane", marker: null, status: 200, upstream: 1, allowedCredits: true },
    { name: "unknown allowed credits", marker: null, status: 429, upstream: 0, allowedCredits: true, creditReading: {} },
    { name: "known empty allowed credits", marker: "1", status: 429, upstream: 0, allowedCredits: true,
      creditReading: { has_credits: false, unlimited: false, overage_limit_reached: false, balance: "0" } },
    { name: "an eligible loaner", marker: null, status: 200, upstream: 1, loaner: true },
    { name: "a quota stamp masking near-expiry auth", marker: null, status: 429, upstream: 0, nearExpiry: true },
    { name: "a model-specific cooldown", marker: null, status: 429, parks: true, upstream: 0, modelCooldown: true },
    { name: "a manual hold", marker: null, status: 429, parks: true, upstream: 0, manual: true },
    { name: "billing-capped credits", marker: null, status: 429, upstream: 0, allowedCredits: true,
      creditReading: { has_credits: true, unlimited: false, overage_limit_reached: true, balance: "0" } },
    { name: "an explicit seat pin", marker: null, status: 429, upstream: 0, pin: true },
    { name: "CVP requirement", marker: null, status: 429, upstream: 0, cvp: true },
    { name: "unadvertised effort", marker: null, status: 429, upstream: 0, effort: "unknown" },
    { name: "unbound request", marker: null, status: 429, upstream: 0, unbound: true },
    { name: "upstream lookalike", marker: null, status: 429, upstream: 1, forged: true },
  ] as const

  it.each(refusalCases.map(testCase => [testCase.name, testCase] as const))("only attests safe GPT refusals over HTTP: %s", async (_name, testCase) => {
    const live = stampedSeatWithCredits()
    const mixed = "managed" in testCase && testCase.managed === "mixed"
    writePool([account(0, { accessToken: live, planType: "pro",
    }),
      ...("loaner" in testCase ? [account(1, { accessToken: seatToken(1), planType: "free" })] : []),
      ...(mixed ? [account(1, { accessToken: seatToken(1), planType: "pro" })] : []),
    ])
    const model = "model" in testCase ? testCase.model : LUNA.model
    const effort = "effort" in testCase ? testCase.effort : "low"
    refusalCatalog(model, "model" in testCase ? testCase.effort : "low")
    if ("allowedCredits" in testCase) saveSettings({ chatgpt: { creditsPolicy: "reserve" } })
    if ("manual" in testCase) saveSettings({ routingHeldProfiles: ["seat0-pace-0"] })
    if ("creditReading" in testCase) {
      wham = url => url.endsWith("/wham/usage") ? Response.json({
        user_id: "user-0", account_id: "workspace-0", plan_type: "pro",
        rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 604_800, reset_at: Math.floor(NOW / 1000) + 3600 } },
        credits: testCase.creditReading,
      }) : undefined
    }
    if ("managed" in testCase || "forged" in testCase) {
      wham = (url, authorization) => {
        if (!url.endsWith("/wham/usage")) return undefined
        const n = authorization === `Bearer ${live}` ? 0 : 1
        return Response.json({
          user_id: `user-${n}`, account_id: `workspace-${n}`, plan_type: "pro",
          ...("managed" in testCase && testCase.managed === "unknown" ? {} : { rate_limit: {
            primary_window: { used_percent: 20, limit_window_seconds: 604_800, reset_at: Math.floor(NOW / 1000) + 3600 },
          } }),
        })
      }
    }
    const proxy = await server("follow-external")
    const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => proxy.app.fetch(request) })
    try {
      await (await realFetch(new URL("/v1/models", listener.url))).json()
      await (await realFetch(new URL("/v1/usage/quota/all", listener.url))).json()
      if ("nearExpiry" in testCase || "modelCooldown" in testCase) {
        writePool([account(0, { accessToken: live, planType: "pro",
          ...("nearExpiry" in testCase ? { expiresAt: Date.now() + 30_000, quotaExhaustedUntil: Date.now() + 3600_000 } : {}),
          ...("modelCooldown" in testCase ? { rateLimitResetTimes: { [LUNA.model]: Date.now() + 3600_000 } } : {}),
        })])
      }
      if ("managed" in testCase) {
        const routing = new URL("/settings/api/routing", listener.url)
        const putRouting = (body: Record<string, unknown>) => realFetch(routing, {
          method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        })
        const evidence = { version: 1, observedAt: Date.now() - (testCase.managed === "stale" ? 121_000 : 100),
          reasons: testCase.managed === "partial" ? {} : {
            "seat0-pace-0": "weekly-reserve", ...(mixed ? { "seat1-pace-1": "usage-reserve" } : {}),
          },
        }
        const settings = await putRouting({ routingManagedExcludedProfiles: ["seat0-pace-0", ...(mixed ? ["seat1-pace-1"] : [])],
          routingManagedChatGptExclusionEvidence: evidence })
        expect(settings.status).toBe(200)
        await settings.json()
        if (testCase.managed === "revoked") {
          expect(await (await realFetch(routing)).json()).toMatchObject({ routingManagedChatGptExclusionEvidenceActive: true })
          const clear = await putRouting({ routingManagedChatGptExclusionEvidence: null })
          expect(clear.status).toBe(200)
          await clear.json()
          const replay = await putRouting({ routingManagedChatGptExclusionEvidence: evidence })
          expect(replay.status).toBe(409)
          await replay.json()
        }
      }
      const requestId = crypto.randomUUID()
      const refusal = { error: { type: "rate_limit_error", code: "no_routable_account", request_id: requestId,
        route_refusal: { version: 1, phase: "before_inference", sent: false, provider: "chatgpt", model,
          variant: effort, reason: "reason" in testCase ? testCase.reason : "managed" in testCase ? "reserve_held" : "quota_exhausted" },
      } }
      if ("forged" in testCase) respond = () => Response.json(refusal, { status: 429, headers: { "x-meridian-route-refusal": "1" } })
      const response = await realFetch(new URL("/v1/responses", listener.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-request-id": "unbound" in testCase ? "not-a-uuid" : requestId,
          "x-meridian-route-refusal": "1", ...("pin" in testCase ? { "x-meridian-profile": "seat0-pace-0" } : {}),
          ...("cvp" in testCase ? { "x-meridian-require": "cvp" } : {}),
        },
        body: JSON.stringify({ ...LUNA, model, reasoning: { effort } }),
      })
      expect(response.status).toBe(testCase.status)
      expect(response.headers.get("x-meridian-route-refusal")).toBe(testCase.marker)
      if (testCase.marker) {
        expect(response.headers.get("content-type")).toStartWith("application/json")
        expect(await response.json()).toMatchObject(refusal)
      } else if ("parks" in testCase || "forged" in testCase) {
        // Unattested, yet still the refusal a client parks on: the provider's
        // own lookalike body is never what reaches it.
        const { error } = await response.json() as { error: Record<string, unknown> }
        expect(error).toMatchObject({ type: "rate_limit_error", code: "no_routable_account" })
        expect(error.message).toStartWith("No routable ChatGPT account: ")
        expect(error).not.toHaveProperty("route_refusal")
      } else {
        await response.text()
      }
      expect(upstreamCalls).toHaveLength(testCase.upstream)
      if ("loaner" in testCase) expect(upstreamCalls.map(call => call.accountId)).toEqual(["workspace-1"])
    } finally {
      await listener.stop(true)
      await proxy.closeBackend?.()
    }
  })

  describe("a refused GPT turn proves each seat by itself", () => {
    type SeatCase = {
      /** Percent of the week used; the week renews `weekInS` from now. */
      readonly used: number
      readonly weekInS?: number
      /** A five-hour window beside the week, spent, renewing this many seconds from now. */
      readonly fiveHoursSpentForS?: number
      /** Kept out by the supervisor, with this typed reason; null when it states none. */
      readonly managed?: string | null
      /** The user's own exclusion or hold. */
      readonly manual?: "routingExcludedProfiles" | "routingHeldProfiles"
      /** Percent of the week its usage reserve lets work use. */
      readonly reserve?: number
      /** Its usage could not be read again, so the last reading is old; or never. */
      readonly reading?: "old" | "none"
      /** The owner switched it off or its login ran out, so it is no candidate or its credentials prove nothing. */
      readonly account?: "disabled" | "expired"
    }
    type Proven = { readonly reason: "quota_exhausted" | "reserve_held"; readonly resetInS: number | null }
    type ProofCase = {
      readonly name: string
      readonly seats: readonly SeatCase[]
      readonly evidenceAgeMs?: number
      readonly credits?: "reserve"
      readonly unread?: true
      /** How long after the readings the turn comes, with none taken since. */
      readonly laterMs?: number
      readonly effort?: string
      readonly headers?: Record<string, string>
      readonly expected: Proven | "managed_pool_blocked" | null
    }
    const id = (n: number) => `seat${n}-pace-${n}`
    const spentWeek = { used: 100, weekInS: 7200 } as const

    const cases: readonly ProofCase[] = [
      { name: "one kept out as spent, one spent", seats: [{ ...spentWeek, managed: "spent" }, { used: 100, weekInS: 3600 }],
        expected: { reason: "quota_exhausted", resetInS: 3600 } },
      { name: "one kept out for its reserve, one spent", seats: [{ used: 20, managed: "weekly-reserve", weekInS: 1800 }, spentWeek],
        expected: { reason: "reserve_held", resetInS: 7200 } },
      { name: "one kept out as spent, one at its own usage reserve", seats: [{ ...spentWeek, managed: "spent" }, { used: 96, weekInS: 10_800, reserve: 95 }],
        expected: { reason: "reserve_held", resetInS: 7200 } },
      { name: "a seat with two spent windows opens at the later reset", seats: [{ used: 100, weekInS: 10_800, fiveHoursSpentForS: 1800, managed: "spent" }, { used: 100, weekInS: 14_400 }],
        expected: { reason: "quota_exhausted", resetInS: 10_800 } },
      { name: "every seat kept out and proven keeps the capacity reason", seats: [{ ...spentWeek, managed: "spent" }, { ...spentWeek, managed: "spent" }],
        expected: { reason: "quota_exhausted", resetInS: 7200 } },
      { name: "one kept out with a reason and an unspent reading of its own, one spent", seats: [{ used: 20, weekInS: 1800, managed: "spent" }, spentWeek],
        expected: { reason: "quota_exhausted", resetInS: 7200 } },
      { name: "one kept out for its reserve though its week is spent, one spent", seats: [{ used: 100, weekInS: 1800, managed: "weekly-reserve" }, spentWeek],
        expected: { reason: "reserve_held", resetInS: 7200 } },
      ...([["old", "an old"], ["none", "no"]] as const).flatMap(([reading, words]): ProofCase[] => [
        { name: `one kept out with a reason and ${words} reading of its own, one spent`, seats: [{ used: 100, weekInS: 3600, managed: "spent", reading }, spentWeek],
          expected: { reason: "quota_exhausted", resetInS: 7200 } },
        { name: `one kept out for its reserve with ${words} reading of its own, one spent`, seats: [{ used: 20, managed: "usage-reserve", reading }, spentWeek],
          expected: { reason: "reserve_held", resetInS: 7200 } },
        { name: `one kept out without a reason and with ${words} reading of its own, one spent`, seats: [{ ...spentWeek, managed: null, reading }, spentWeek], expected: null },
        { name: `one kept out on an old reason with ${words} reading of its own, one spent`, seats: [{ ...spentWeek, managed: "spent", reading }, spentWeek],
          evidenceAgeMs: 121_000, expected: null },
        { name: `one kept out with a reason, the spent one with ${words} reading`, seats: [{ ...spentWeek, managed: "spent" }, { ...spentWeek, reading }],
          expected: null },
      ]),
      { name: "one kept out with a reason, the spent one read just within two minutes", seats: [{ ...spentWeek, managed: "spent", reading: "none" }, spentWeek],
        laterMs: 110_000, expected: { reason: "quota_exhausted", resetInS: 7200 } },
      { name: "one kept out with a reason, the spent one read over two minutes ago", seats: [{ ...spentWeek, managed: "spent" }, spentWeek],
        laterMs: 121_000, expected: null },
      ...(["disabled", "expired"] as const).map((account): ProofCase => (
        { name: `one kept out with a reason and ${account}, one spent`, seats: [{ used: 100, weekInS: 3600, managed: "spent", account, reading: "none" }, spentWeek],
          expected: { reason: "quota_exhausted", resetInS: 7200 } })),
      { name: "one kept out with a reason, the other's plan not known to offer the effort", seats: [{ ...spentWeek, managed: "spent" }, spentWeek],
        effort: "unknown", expected: null },
      { name: "one kept out without a reason, one spent", seats: [{ ...spentWeek, managed: null }, spentWeek], expected: null },
      { name: "one kept out on old evidence, one spent", seats: [{ ...spentWeek, managed: "spent" }, spentWeek], evidenceAgeMs: 121_000, expected: null },
      { name: "one kept out, the spent one may pay with credits of unknown balance", seats: [{ ...spentWeek, managed: "spent" }, spentWeek], credits: "reserve", expected: null },
      { name: "one kept out, the spent one excluded by the user", seats: [{ ...spentWeek, managed: "spent" }, { ...spentWeek, manual: "routingExcludedProfiles" }], expected: null },
      { name: "all kept out, one without a reason", seats: [{ ...spentWeek, managed: "spent" }, { ...spentWeek, managed: null }], expected: "managed_pool_blocked" },
      { name: "all kept out on an old reason", seats: [{ ...spentWeek, managed: "spent" }], evidenceAgeMs: 121_000, expected: "managed_pool_blocked" },
      { name: "all kept out with reasons before any usage or catalog was read", seats: [{ ...spentWeek, managed: "spent" }, { ...spentWeek, managed: "spent" }],
        unread: true, expected: { reason: "quota_exhausted", resetInS: null } },
      { name: "all kept out for their reserves, no opening proven", seats: [{ used: 20, managed: "usage-reserve" }, { used: 100, managed: "weekly-reserve" }],
        expected: { reason: "reserve_held", resetInS: null } },
      { name: "all kept out before any usage or catalog was read", seats: [{ used: 20, managed: null }, { used: 20, managed: null }], unread: true, expected: "managed_pool_blocked" },
      { name: "all kept out, one also excluded by the user", seats: [{ ...spentWeek, managed: null }, { ...spentWeek, managed: null, manual: "routingExcludedProfiles" }], expected: null },
      { name: "all kept out, one also held", seats: [{ ...spentWeek, managed: null }, { ...spentWeek, managed: null, manual: "routingHeldProfiles" }], expected: null },
      { name: "all kept out, no request id", seats: [{ used: 20, managed: null }], headers: { "x-request-id": "not-a-uuid" }, expected: null },
      { name: "all kept out, a routing requirement", seats: [{ used: 20, managed: null }], headers: { "x-meridian-require": "restricted" }, expected: null },
      { name: "all kept out, a loaner tier", seats: [{ used: 20, managed: null }], headers: { "x-meridian-loaner-tier": "unrestricted" }, expected: null },
    ]

    const putRouting = (app: { fetch: (r: Request) => Response | Promise<Response> }, body: Record<string, unknown>) =>
      app.fetch(new Request("http://localhost/settings/api/routing", {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }))
    const attesting = (requestId: string) => ({ "x-meridian-route-refusal": "1", "x-request-id": requestId })

    it.each(cases.map(testCase => [testCase.name, testCase] as const))("%s", async (_name, testCase) => {
      resetCodexUsageCache()
      const { seats } = testCase
      writePool(seats.map((seat, n) => account(n, { accessToken: seatToken(n), planType: "pro",
        ...(seat.account === "disabled" ? { enabled: false } : seat.account === "expired" ? { expiresAt: NOW - 60_000 } : {}),
        // Work is sent to a seat nobody has read, unless its owner recorded it as spent.
        ...(seat.reading === "none" && seat.managed === undefined ? { quotaExhaustedUntil: NOW + 3_600_000 } : {}) })))
      refusalCatalog()
      if (testCase.credits) saveSettings({ chatgpt: { creditsPolicy: testCase.credits } })
      const seatsRead = (reading: SeatCase["reading"]) => new Set(seats.flatMap((seat, n) => seat.reading === reading ? [n] : []))
      let failing = seatsRead("none")
      const resetAt = (inS: number) => Math.floor(NOW / 1000) + inS
      wham = (url, authorization) => {
        const n = seats.findIndex((_, index) => authorization === `Bearer ${seatToken(index)}`)
        const seat = seats[n]
        if (!url.endsWith("/wham/usage") || !seat || failing.has(n)) return undefined
        const week = { used_percent: seat.used, limit_window_seconds: 604_800, reset_at: resetAt(seat.weekInS ?? 7200) }
        return Response.json({ user_id: `user-${n}`, account_id: `workspace-${n}`, plan_type: "pro",
          rate_limit: seat.fiveHoursSpentForS === undefined ? { primary_window: week } : {
            primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: resetAt(seat.fiveHoursSpentForS) }, secondary_window: week,
          } })
      }
      const { app } = await server("follow-external")
      const clock = Date.now
      try {
        if (!testCase.unread) {
          await get(app, "/v1/models")
          await get(app, "/v1/usage/quota/all")
          const old = seatsRead("old")
          if (old.size > 0) {
            failing = old
            Date.now = () => clock() + 10 * 60_000
            await get(app, "/v1/usage/quota/all")
          }
        }
        if (testCase.laterMs) Date.now = () => clock() + testCase.laterMs!
        const named = (list: "routingExcludedProfiles" | "routingHeldProfiles") => seats.flatMap((seat, n) => seat.manual === list ? [id(n)] : [])
        const saved = await putRouting(app, {
          routingManagedExcludedProfiles: seats.flatMap((seat, n) => seat.managed !== undefined ? [id(n)] : []),
          routingExcludedProfiles: named("routingExcludedProfiles"),
          routingHeldProfiles: named("routingHeldProfiles"),
          usageReserves: Object.fromEntries(seats.flatMap((seat, n) => seat.reserve ? [[id(n), { seven_day: { floor: seat.reserve, ceiling: seat.reserve } }]] : [])),
          routingManagedChatGptExclusionEvidence: { version: 1, observedAt: Date.now() - (testCase.evidenceAgeMs ?? 100),
            reasons: Object.fromEntries(seats.flatMap((seat, n) => seat.managed ? [[id(n), seat.managed]] : [])) },
        })
        expect(saved.status).toBe(200)

        const requestId = crypto.randomUUID()
        const body = { ...LUNA, reasoning: { effort: testCase.effort ?? "low" } }
        const response = await app.fetch(responses(body, { ...attesting(requestId), ...testCase.headers }))
        const { error } = await response.json() as { error: Record<string, unknown> }
        const { expected } = testCase
        expect(response.headers.get("x-meridian-route-refusal")).toBe(expected ? "1" : null)
        expect(upstreamCalls).toHaveLength(0)
        if (!expected) {
          expect(error).not.toHaveProperty("route_refusal")
          return
        }
        expect(response.status).toBe(429)
        expect(error).toMatchObject({ type: "rate_limit_error", code: "no_routable_account", request_id: requestId })
        expect(error.route_refusal).toEqual({ version: 1, phase: "before_inference", sent: false, provider: "chatgpt",
          model: LUNA.model, variant: "low", reason: expected === "managed_pool_blocked" ? expected : expected.reason })
        if (expected === "managed_pool_blocked") {
          // It says nothing about capacity: the rest is the refusal an unbound client gets.
          const plain = await (await app.fetch(responses(body))).json() as { error: Record<string, unknown> }
          const { route_refusal: _receipt, request_id: _bound, ...rest } = error
          const { request_id: _own, ...ordinary } = plain.error
          expect(rest).toEqual(ordinary)
        } else {
          const reset = expected.resetInS === null ? null : new Date(resetAt(expected.resetInS) * 1000).toISOString()
          expect(error.reset_at).toBe(reset)
          expect(error.recovery).toMatchObject({ kind: "wait", reason: "no_capacity", retry_at: reset })
        }
      } finally {
        Date.now = clock
      }
    })

    it.each([["asked", 1], ["asked again after a dropped connection", 2]] as const)("attests nothing once a seat was %s, also when the supervisor keeps every seat out meanwhile", async (_name, asks) => {
      writePool([account(0), account(1)])
      saveSettings({ routingManagedExcludedProfiles: [id(0)] })
      respond = (_call, index) => {
        if (index + 1 < asks) throw Object.assign(new Error("dropped"), { code: "ECONNRESET" })
        saveSettings({ routingManagedExcludedProfiles: [id(0), id(1)] })
        return rateLimited(codexWindows([{ minutes: 10080, used: 100, resetInS: 3600 }]))
      }
      const { app } = await server("follow-external")
      const asked = await app.fetch(responses({ ...LUNA, reasoning: { effort: "low" } }, attesting(crypto.randomUUID())))
      expect(asked.status).toBe(429)
      expect(asked.headers.get("x-meridian-route-refusal")).toBeNull()
      expect((await asked.json() as { error: object }).error).not.toHaveProperty("route_refusal")
      expect(upstreamCalls.map(call => call.accountId)).toEqual(Array(asks).fill("workspace-1"))

      const next = await app.fetch(responses({ ...LUNA, reasoning: { effort: "low" } }, attesting(crypto.randomUUID())))
      expect((await next.json() as { error: object }).error).toMatchObject({ route_refusal: { reason: "managed_pool_blocked" } })
      expect(upstreamCalls).toHaveLength(asks)
    })

    it("serves a turn pinned to a seat the supervisor keeps out, without a receipt", async () => {
      writePool([account(0)])
      saveSettings({ routingManagedExcludedProfiles: [id(0)] })
      const { app } = await server("follow-external")
      const pinned = await app.fetch(responses({ ...LUNA, reasoning: { effort: "low" } }, { ...attesting(crypto.randomUUID()), "x-meridian-profile": id(0) }))
      expect(pinned.status).toBe(200)
      expect(pinned.headers.get("x-meridian-route-refusal")).toBeNull()
      await pinned.text()
      expect(upstreamCalls).toHaveLength(1)
    })
  })

  it.each(["max", "xhigh"] as const)("checks GPT Sol %s literally for the preferred-route return", async (effort) => {
    resetCodexUsageCache()
    const model = "gpt-6.2-sol"
    refusalCatalog(model, effort)
    writePool([account(0, { accessToken: seatToken(0), planType: "pro" })])
    wham = url => url.endsWith("/wham/usage") ? Response.json({
      user_id: "user-0", account_id: "workspace-0", plan_type: "pro",
      rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 604_800, reset_at: Math.floor(NOW / 1000) + 3600 } },
    }) : undefined
    const { app, closeBackend } = await server("follow-external")
    const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => app.fetch(request) })
    try {
      await (await realFetch(new URL("/v1/models", listener.url))).json()
      await (await realFetch(new URL("/v1/usage/quota/all", listener.url))).json()
      const usageCallsBefore = whamCalls.length
      const clock = Date.now
      const check = async (variant: string, available: boolean, headers?: Record<string, string>) => {
        const url = new URL("/profiles/route-availability", listener.url)
        url.search = new URLSearchParams({ provider: "chatgpt", model, variant }).toString()
        const response = await realFetch(url, { headers })
        expect(response.headers.get("cache-control")).toBe("no-store")
        expect(await response.json()).toMatchObject({ version: 1, provider: "chatgpt", model, variant, available })
      }
      await check(effort, true)
      await check(effort === "max" ? "xhigh" : "max", false)
      await check("default", false)
      await check(effort, true, { "x-meridian-profile": "seat0-pace-0" })
      await check(effort, false, { "x-meridian-profile": "nobody" })
      await check(effort, false, { "x-meridian-require": "cvp" })
      const observedAt = Date.now()
      const validUntil = observedAt + 15_000
      const seat = "seat0-pace-0"
      const saved = await realFetch(new URL("/settings/api/routing", listener.url), { method: "PUT",
        headers: { "content-type": "application/json" }, body: JSON.stringify({
          usageReserves: { [seat]: { seven_day: { floor: 10, ceiling: 10 } } },
          routingLoanerTiers: { version: 1, pools: { openai: { observedAt, validUntil,
            profiles: [seat], prioritized: [seat], unrestricted: [seat] } } },
        }) })
      expect(saved.status).toBe(200)
      const exact = new URL("/profiles/route-availability", listener.url)
      exact.search = new URLSearchParams({ provider: "chatgpt", model, variant: effort, loaner_tier: "unrestricted" }).toString()
      expect(await (await realFetch(exact)).json()).toMatchObject({ version: 1, provider: "chatgpt", model, variant: effort,
        loaner_tier: "unrestricted", available: true, routable_allotment: 0.8, valid_until: validUntil })
      const strictly = (strict: boolean) => saveSettings({ usageReserves: { [seat]: { seven_day: { floor: 10, ceiling: 10 }, ...(strict ? { strict } : {}) } } })
      strictly(true)
      expect(await (await realFetch(exact)).json()).toMatchObject({ loaner_tier: "unrestricted", available: false })
      strictly(false)
      exact.searchParams.set("loaner_tier", "prioritized")
      expect(await (await realFetch(exact)).json()).toMatchObject({ loaner_tier: "prioritized", available: false, observed_at: null, valid_until: null })
      exact.searchParams.append("loaner_tier", "unrestricted")
      expect((await realFetch(exact)).status).toBe(400)
      exact.searchParams.set("loaner_tier", "unrestricted")
      Date.now = () => validUntil
      try {
        expect(await (await realFetch(exact)).json()).toMatchObject({ loaner_tier: "unrestricted", available: false, valid_until: null })
      } finally { Date.now = clock }
      Date.now = () => clock() + 31_000
      try { await check(effort, false) } finally { Date.now = clock }
      writePool([account(0, { accessToken: seatToken(0, Math.floor(NOW / 1000) + 7200), planType: "pro" })])
      await check(effort, false)
      expect(whamCalls).toHaveLength(usageCallsBefore)
      expect(upstreamCalls).toEqual([])
    } finally {
      await listener.stop(true)
      await closeBackend?.()
    }
  })
  type CreditsQuota = { profiles: Array<{ id: string; credits: { balance: number | null } | null; creditsPolicy: string | null; creditsPolicySource: string | null; planSpent: boolean; servingOnCredits: boolean }> }

  it("serves a seat the owner stamped as spent on its Codex credits under the reserve policy, and says so on its card", async () => {
    const live = stampedSeatWithCredits()
    saveSettings({ chatgpt: { creditsPolicy: "reserve" } })
    const before = snapshotPoolDir()
    const { app } = await server("follow-external")
    const response = await app.fetch(responses(LUNA))
    expect(response.status).toBe(200)
    await response.text()
    expect(upstreamCalls.map(call => call.authorization)).toEqual([`Bearer ${live}`])
    expect(whamCalls.some(call => call.url.endsWith("/wham/usage"))).toBe(true)
    expect(tokenCalls).toBe(0)
    expect(snapshotPoolDir()).toEqual(before)

    const quota = await (await app.fetch(new Request("http://localhost/v1/usage/quota/all"))).json() as CreditsQuota
    expect(quota.profiles[0]).toMatchObject({
      credits: { balance: 62_500 }, creditsPolicy: "reserve", creditsPolicySource: "default", planSpent: true, servingOnCredits: true,
    })
  })

  it("leaves a plan-exhausted seat idle by default, however many credits it holds", async () => {
    stampedSeatWithCredits()
    const { app } = await server("follow-external")
    const response = await app.fetch(responses(LUNA))
    expect(response.status).toBe(429)
    await response.text()
    expect(upstreamCalls).toEqual([])

    const quota = await (await app.fetch(new Request("http://localhost/v1/usage/quota/all"))).json() as CreditsQuota
    expect(quota.profiles[0]).toMatchObject({ creditsPolicy: "never", planSpent: true, servingOnCredits: false })
  })

  it("renames a seat the way a Claude profile is renamed: the old name keeps answering", async () => {
    writePool([account(0), account(1)])
    const before = snapshotPoolDir()
    const { app } = await server("follow-external")
    const renamed = await post(app, "/profiles/rename", { from: "seat0-pace-0", to: "enrique-pro" })
    expect(renamed.status).toBe(200)
    expect(await renamed.json()).toEqual({ success: true, from: "seat0-pace-0", to: "enrique-pro", aliases: ["seat0-pace-0"], provider: "chatgpt" })
    const list = await get<ListBody>(app, "/profiles/list")
    expect(list.profiles.map(p => [p.id, p.aliases ?? null])).toEqual([["enrique-pro", ["seat0-pace-0"]], ["seat1-pace-1", null]])

    // The former id still selects the seat and pins a request to it.
    expect(await (await post(app, "/profiles/active", { profile: "seat0-pace-0" })).json()).toEqual({ success: true, activeProfile: "enrique-pro", provider: "chatgpt" })
    await (await app.fetch(responses(LUNA, { "x-meridian-profile": "seat0-pace-0" }))).text()
    expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-0"])
    expect(telemetryStore.getRecent({ limit: 1 })[0]).toMatchObject({ adapter: "chatgpt", profileId: "enrique-pro" })

    expect((await post(app, "/profiles/rename", { from: "enrique-pro", to: "seat1-pace-1" })).status).toBe(400)
    expect((await post(app, "/profiles/rename", { from: "enrique-pro", to: "Enrique Pro" })).status).toBe(400)
    // A name is Meridian's setting: the owner's store is not touched.
    expect(snapshotPoolDir()).toEqual(before)
    expect(tokenCalls).toBe(0)
  })

  it("answers a remove of a followed seat with where to remove it, and removes nothing", async () => {
    writePool([account(0), account(1)])
    const before = snapshotPoolDir()
    const { app } = await server("follow-external")
    const res = await post(app, "/profiles/chatgpt/remove", { profile: "seat1-pace-1" })
    expect(res.status).toBe(409)
    const body = await res.json() as { error: string; code: string; provider: string }
    expect(body).toMatchObject({ code: "owned_elsewhere", provider: "chatgpt" })
    expect(body.error).toContain("oc-codex-multi-auth owns")
    expect(body.error).toContain("codex-remove index=2 confirm=true")
    expect((await get<ListBody>(app, "/profiles/list")).profiles.map(p => p.id)).toEqual(["seat0-pace-0", "seat1-pace-1"])
    expect(snapshotPoolDir()).toEqual(before)
  })

  it("says who owns the seats' logins, and keeps a Claude profile off a seat's name", async () => {
    writePool([account(0)])
    const { app } = await server("follow-external")
    const list = await get<ListBody & { chatgpt?: { owner: Record<string, unknown> } }>(app, "/profiles/list")
    expect(list.chatgpt?.owner).toMatchObject({ name: "oc-codex-multi-auth", mode: "follow-external", login: "opencode auth login" })
    expect(list.profiles[0]).toMatchObject({ owner: { account: 1, remove: "codex-remove index=1 confirm=true" } })
    expect((await post(app, "/profiles/add/start", { profile: "seat0-pace-0" })).status).toBe(400)
  })

  it("fails over in the order saved on the Profiles page, after the active seat", async () => {
    writePool([account(0), account(1), account(2)])
    const { app } = await server("follow-external")
    const saved = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileOrder: ["seat2-pace-2", "seat1-pace-1", "seat0-pace-0"] }),
    }))
    expect(saved.status).toBe(200)
    const routing = await get<{ profiles: string[]; profileOrder: string[] }>(app, "/settings/api/routing")
    expect(routing.profiles).toEqual(["seat0-pace-0", "seat1-pace-1", "seat2-pace-2"])
    expect(routing.profileOrder).toEqual(["seat2-pace-2", "seat1-pace-1", "seat0-pace-0"])

    respond = call => call.accountId === "workspace-0"
      ? rateLimited(codexWindows([{ minutes: 10080, used: 100, resetInS: 86400 }]))
      : completed()
    const res = await app.fetch(responses(LUNA))
    expect(res.status).toBe(200)
    await res.text()
    // The owner's pick (seat 0) leads; the saved order, not the store's, follows.
    expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-0", "workspace-2"])
  })

  it("holds a seat back at its usage reserve: work moves on, a pin and the pointer are refused, a warm still reaches it, its card says why", async () => {
    writePool([account(0), account(1)])
    respond = call => call.accountId === "workspace-0"
      ? completed("pong", codexWindows([{ minutes: 10080, used: 96, resetInS: 3 * 86400 }]))
      : completed()
    const { app } = await server("follow-external")
    // Seat 0's own answer states its weekly window at 96%.
    await (await app.fetch(responses(LUNA, { "x-meridian-profile": "seat0-pace-0" }))).text()
    const saved = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ usageReserves: { "seat0-pace-0": { seven_day: { floor: 95, ceiling: 95 } } } }),
    }))
    expect(saved.status).toBe(200)

    await (await app.fetch(responses(LUNA))).text()
    const pinned = await app.fetch(responses(LUNA, { "x-meridian-profile": "seat0-pace-0" }))
    expect(pinned.status).toBe(429)
    await pinned.text()
    expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-0", "workspace-1"])

    const pointed = await post(app, "/profiles/active", { profile: "seat0-pace-0" })
    expect(pointed.status).toBe(409)
    expect(await pointed.json()).toMatchObject({ code: "usage_reserve" })

    const warmed = await post(app, "/profiles/seat0-pace-0/warm")
    expect(warmed.status).toBe(200)
    await warmed.text()
    expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-0", "workspace-1", "workspace-0"])

    const quota = await get<{ profiles: Array<{ id: string; reserve?: unknown }> }>(app, "/v1/usage/quota/all")
    expect(quota.profiles.find(p => p.id === "seat0-pace-0")?.reserve).toMatchObject({
      held: true,
      reason: "weekly at 96%, capped at 95%",
      windows: { seven_day: { floor: 95, ceiling: 95, allowance: 95, held: true } },
    })
    expect(quota.profiles.find(p => p.id === "seat1-pace-1")).not.toHaveProperty("reserve")
  })

  describe("a pool turn no seat can take parks the client instead of failing it", () => {
    type Parked = { error: { type: string; code: string; message: string; reset_at: string | null; profiles: Array<{ id: string; reason: string; resets_at: string | null }> } }
    const expectParked = async (res: Response) => {
      expect(res.status).toBe(429)
      expect(res.headers.get("x-meridian-route-refusal")).toBeNull()
      const body = await res.json() as Parked
      expect(body.error).toMatchObject({ type: "rate_limit_error", code: "no_routable_account" })
      expect(body.error.message).toStartWith("No routable ChatGPT account: ")
      return body.error
    }

    it("when routing keeps every seat out", async () => {
      writePool([account(0), account(1)])
      saveSettings({ routingManagedExcludedProfiles: ["seat0-pace-0", "seat1-pace-1"] })
      const { app } = await server("follow-external")
      const error = await expectParked(await app.fetch(responses(LUNA)))
      expect(error.profiles.map(p => [p.id, p.reason])).toEqual([["seat0-pace-0", "excluded"], ["seat1-pace-1", "excluded"]])
      expect(upstreamCalls).toHaveLength(0)
    })

    it("when every seat it asked is spent, with the soonest reset", async () => {
      writePool([account(0), account(1)])
      respond = call => rateLimited(codexWindows([{ minutes: 10080, used: 100, resetInS: call.accountId === "workspace-0" ? 7200 : 3600 }]))
      const { app } = await server("follow-external")
      const res = await app.fetch(responses(LUNA))
      expect(res.headers.get("retry-after")).not.toBeNull()
      const error = await expectParked(res)
      expect(error.profiles.map(p => [p.id, p.reason])).toEqual([["seat0-pace-0", "spent"], ["seat1-pace-1", "spent"]])
      expect(Date.parse(error.reset_at!)).toBeLessThan(Date.now() + 3700_000)
      expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-0", "workspace-1"])
    })

    it("when the only seat left refuses the model and another seat's plan has it, without asking that seat again", async () => {
      writePool([account(0), account(1)])
      saveSettings({ routingManagedExcludedProfiles: ["seat0-pace-0"] })
      respond = () => new Response(JSON.stringify({ detail: "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account." }),
        { status: 400, headers: { "content-type": "application/json" } })
      const { app } = await server("follow-external")
      for (let turn = 0; turn < 2; turn++) {
        const error = await expectParked(await app.fetch(responses({ ...LUNA, model: "gpt-6.2-sol" })))
        expect(error.profiles.map(p => [p.id, p.reason])).toEqual([["seat0-pace-0", "excluded"], ["seat1-pace-1", "model_benched"]])
      }
      expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-1"])
    })

    it("skips a seat whose plan lacks the model up front, and still serves the models it has", async () => {
      resetCodexUsageCache()
      writePool([account(0, { accessToken: seatToken(0), planType: "pro" }), account(1, { accessToken: seatToken(1), planType: "free" })])
      catalog = () => Response.json({ models: [
        { slug: "gpt-6.2-sol", visibility: "list", available_in_plans: ["pro"], supported_reasoning_levels: [{ effort: "low" }] },
        { slug: LUNA.model, visibility: "list", available_in_plans: ["pro", "free"], supported_reasoning_levels: [{ effort: "low" }] },
      ] })
      wham = (url, authorization) => {
        if (!url.endsWith("/wham/usage")) return undefined
        const n = authorization === `Bearer ${seatToken(0)}` ? 0 : 1
        return Response.json({ user_id: `user-${n}`, account_id: `workspace-${n}`, plan_type: n === 0 ? "pro" : "free",
          rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 604_800, reset_at: Math.floor(NOW / 1000) + 3600 } } })
      }
      saveSettings({ routingManagedExcludedProfiles: ["seat0-pace-0"] })
      const { app } = await server("follow-external")
      await (await app.fetch(new Request("http://localhost/v1/models"))).json()
      await get(app, "/v1/usage/quota/all")
      const error = await expectParked(await app.fetch(responses({ ...LUNA, model: "gpt-6.2-sol", reasoning: { effort: "low" } })))
      expect(error.profiles.map(p => [p.id, p.reason])).toEqual([["seat0-pace-0", "excluded"], ["seat1-pace-1", "model_benched"]])
      expect(upstreamCalls).toHaveLength(0)
      const luna = await app.fetch(responses({ ...LUNA, reasoning: { effort: "low" } }))
      expect(luna.status).toBe(200)
      await luna.text()
      expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-1"])
    })

    it("still ends the turn on the backend's answer when every seat refuses the model", async () => {
      writePool([account(0), account(1)])
      const detail = "The 'gpt-5.4-nano' model is not supported when using Codex with a ChatGPT account."
      respond = () => new Response(JSON.stringify({ detail }), { status: 400, headers: { "content-type": "application/json" } })
      const { app } = await server("follow-external")
      const res = await app.fetch(responses({ ...LUNA, model: "gpt-5.4-nano" }))
      expect(res.status).toBe(400)
      await res.text()
    })
  })

  it("counts in /health only the seats routing lets take work", async () => {
    writePool([account(0), account(1), account(2)])
    saveSettings({ routingManagedExcludedProfiles: ["seat1-pace-1"] })
    const { app } = await server("follow-external")
    const health = await get<{ chatgpt: { accounts: number; eligible: number; ready: number } }>(app, "/health")
    expect(health.chatgpt).toMatchObject({ accounts: 3, eligible: 3, ready: 2 })
  })

  describe("a seat benched for its spent week, after the week renews", () => {
    const resetIn = (seconds: number) => Math.floor(NOW / 1000) + seconds
    const week = (used: number, resetInS: number) => ({ used_percent: used, limit_window_seconds: 604_800, reset_at: resetIn(resetInS) })

    /** Bench seat 0 on a 429 for its spent week, then read usage again later with `after` as seat 0's reading. */
    async function benchThenRead(after: () => Response) {
      resetCodexUsageCache()
      writePool([account(0, { accessToken: seatToken(0), planType: "pro" }), account(1, { accessToken: seatToken(1), planType: "pro" })])
      respond = call => call.accountId === "workspace-0"
        ? rateLimited(codexWindows([{ minutes: 10080, used: 100, resetInS: 3 * 86_400 }]))
        : completed()
      const { app } = await server("follow-external")
      const { prompt_cache_key: _conversation, ...uncached } = LUNA
      const first = await app.fetch(responses({ ...uncached, stream: false }))
      expect(first.status).toBe(200)
      expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-0", "workspace-1"])
      expect((await get<{ chatgpt: { benched: number } }>(app, "/health")).chatgpt.benched).toBe(1)

      // The provider renews the week; a later usage reading says so.
      respond = () => completed()
      wham = (url, authorization) => {
        if (!url.endsWith("/wham/usage")) return undefined
        if (authorization === `Bearer ${seatToken(0)}`) return after()
        return Response.json({ user_id: "user-1", account_id: "workspace-1", plan_type: "pro", rate_limit: { primary_window: week(10, 5 * 86_400) } })
      }
      resetCodexUsageCache()
      const clock = Date.now
      Date.now = () => clock() + 60_000
      try {
        await get(app, "/v1/usage/quota/all")
        const health = await get<{ chatgpt: { ready: number; benched: number; nextSeatFreeAt?: string } }>(app, "/health")
        const second = await app.fetch(responses({ ...uncached, stream: false }))
        expect(second.status).toBe(200)
        return { health: health.chatgpt, served: upstreamCalls.at(-1)!.accountId }
      } finally {
        Date.now = clock
      }
    }

    it("takes work again once a newer reading shows the week renewed", async () => {
      const { health, served } = await benchThenRead(() => Response.json({ user_id: "user-0", account_id: "workspace-0", plan_type: "pro",
        rate_limit: { primary_window: week(0, 7 * 86_400) } }))
      expect(health).toMatchObject({ ready: 2, benched: 0 })
      expect(health.nextSeatFreeAt).toBeUndefined()
      expect(served).toBe("workspace-0")
    })

    it("stays benched when the newer reading names no window, or still a spent one", async () => {
      const empty = await benchThenRead(() => Response.json({ user_id: "user-0", account_id: "workspace-0", plan_type: "pro" }))
      expect(empty.health).toMatchObject({ ready: 1, benched: 1 })
      expect(Date.parse(empty.health.nextSeatFreeAt!)).toBeGreaterThan(Date.now() + 2 * 86_400_000)
      expect(empty.served).toBe("workspace-1")
      upstreamCalls = []
      const spent = await benchThenRead(() => Response.json({ user_id: "user-0", account_id: "workspace-0", plan_type: "pro",
        rate_limit: { primary_window: week(100, 3 * 86_400) } }))
      expect(spent.health).toMatchObject({ ready: 1, benched: 1 })
      expect(spent.served).toBe("workspace-1")
    })
  })

  it("names in /health when the first seat that cannot take work opens, from its plan windows when nothing is benched", async () => {
    resetCodexUsageCache()
    const resetIn = (seconds: number) => Math.floor(NOW / 1000) + seconds
    writePool([account(0, { accessToken: seatToken(0), planType: "pro" }), account(1, { accessToken: seatToken(1), planType: "pro" })])
    wham = (url, authorization) => {
      if (!url.endsWith("/wham/usage")) return undefined
      const n = authorization === `Bearer ${seatToken(0)}` ? 0 : 1
      return Response.json({ user_id: `user-${n}`, account_id: `workspace-${n}`, plan_type: "pro", rate_limit: n === 0
        ? { primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: resetIn(7200) },
            secondary_window: { used_percent: 40, limit_window_seconds: 604_800, reset_at: resetIn(5 * 86_400) } }
        : { primary_window: { used_percent: 100, limit_window_seconds: 604_800, reset_at: resetIn(3 * 86_400) } } })
    }
    const { app } = await server("follow-external")
    await get(app, "/v1/usage/quota/all")
    const health = await get<{ chatgpt: { ready: number; benched: number; nextSeatFreeAt?: string } }>(app, "/health")
    expect(health.chatgpt).toMatchObject({ ready: 0, benched: 0, nextSeatFreeAt: new Date(resetIn(7200) * 1000).toISOString() })
    expect(upstreamCalls).toEqual([])
  })
})

describe("owned mode signs its own seats in", () => {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const signedIn = `${part({ alg: "none" })}.${part({
    exp: Math.floor(NOW / 1000) + 3600,
    email: "fresh@example.test",
    "https://api.openai.com/auth": { chatgpt_account_id: "workspace-9", chatgpt_account_user_id: "user-9__workspace-9" },
  })}.sig`
  const post = (app: { fetch: (r: Request) => Response | Promise<Response> }, path: string, body: unknown) =>
    app.fetch(new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }))

  async function awaitGatewayEvent<T>(event: Promise<T>, description: string): Promise<T> {
    const deadline = Promise.withResolvers<never>()
    const timeout = setTimeout(() => deadline.reject(new Error(`Timed out waiting for ${description}`)), 10_000)
    try {
      return await Promise.race([event, deadline.promise])
    } finally {
      clearTimeout(timeout)
    }
  }

  let storeDir: string
  let storePath: string
  let codeExchanges = 0
  beforeEach(() => {
    storeDir = join(dir, "meridian-gpt")
    storePath = join(storeDir, "chatgpt-accounts.json")
    process.env.MERIDIAN_CHATGPT_STORE_PATH = storePath
    codeExchanges = 0
    __setChatGptLoginListenOverride(async () => null)
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === TOKEN_URL && new URLSearchParams(String(init?.body)).get("grant_type") === "authorization_code") {
        codeExchanges++
        return new Response(JSON.stringify({ access_token: signedIn, refresh_token: "rt-signed-in", id_token: signedIn, expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } })
      }
      return mockFetch(input, init)
    }) as typeof fetch
  })
  afterEach(() => { __setChatGptLoginListenOverride(null) })

  it("starts with an empty store, takes the lease, and tells a GPT client to connect an account", async () => {
    const proxy = await server("owned")
    await proxy.chatGpt!.acquire()
    try {
      expect(existsSync(`${storePath}.lock`)).toBe(true)
      const res = await proxy.app.fetch(responses(LUNA))
      expect(res.status).toBe(401)
      const body = await res.json() as { error: { type: string; message: string } }
      expect(body.error.type).toBe("authentication_error")
      expect(body.error.message).toContain("No ChatGPT account is connected")
      expect(body.error.message).toContain("/profiles")
      expect(upstreamCalls).toHaveLength(0)
      expect(sdkCalls).toBe(0)
      expect(existsSync(storePath)).toBe(false)
    } finally {
      proxy.chatGpt!.release()
    }
  })

  it("signs a seat in from the web UI into a private store, then serves and renews it", async () => {
    const proxy = await server("owned")
    await proxy.chatGpt!.acquire()
    try {
      const list = await (await proxy.app.fetch(new Request("http://localhost/profiles/list"))).json() as { chatgpt: { owner: Record<string, unknown> } }
      expect(list.chatgpt.owner).toMatchObject({ name: "meridian", mode: "owned", webSignIn: true })

      const started = await (await post(proxy.app, "/profiles/chatgpt/connect/start", { returnTo: "https://meridian.example/profiles" })).json() as { connectId: string; authorizeUrl: string; loopback: boolean }
      expect(started.loopback).toBe(false)
      const state = new URL(started.authorizeUrl).searchParams.get("state")
      const done = await post(proxy.app, "/profiles/chatgpt/connect/complete", {
        connectId: started.connectId, url: `http://127.0.0.1:1455/auth/callback?code=one-time&state=${state}`,
      })
      const doneText = await done.text()
      expect(done.status).toBe(200)
      expect(doneText).not.toContain("rt-signed-in")
      expect(JSON.parse(doneText)).toEqual({ success: true, seat: "user-9__workspace-9", email: "fresh@example.test" })
      expect(codeExchanges).toBe(1)

      const status = await (await proxy.app.fetch(new Request(`http://localhost/profiles/chatgpt/connect/status?connectId=${started.connectId}`))).json()
      expect(status).toMatchObject({ status: "completed", accountUserId: "user-9__workspace-9" })

      expect(statSync(storeDir).mode & 0o777).toBe(0o700)
      expect(statSync(storePath).mode & 0o777).toBe(0o600)
      const stored = JSON.parse(readFileSync(storePath, "utf8")) as { accounts: Array<Record<string, unknown>> }
      expect(stored.accounts.map(a => [a.accountUserId, a.accountId, a.email, a.exchangeStartedAt])).toEqual([["user-9__workspace-9", "workspace-9", "fresh@example.test", null]])

      const served = await proxy.app.fetch(responses(LUNA))
      expect(served.status).toBe(200)
      await served.text()
      expect(upstreamCalls.at(-1)).toMatchObject({ authorization: `Bearer ${signedIn}`, accountId: "workspace-9" })
      expect(tokenCalls).toBe(0)

      const profiles = await (await proxy.app.fetch(new Request("http://localhost/profiles/list"))).json() as { profiles: Array<{ id: string; seat?: string }> }
      const seat = profiles.profiles.find(p => p.seat === "user-9__workspace-9")!
      const renewed = await post(proxy.app, "/profiles/chatgpt/refresh", { profile: seat.id })
      expect(renewed.status).toBe(200)
      expect(await renewed.json()).toMatchObject({ status: "refreshed", profile: seat.id })
      expect(tokenCalls).toBe(1)
      const rotated = JSON.parse(readFileSync(storePath, "utf8")) as { accounts: Array<Record<string, unknown>> }
      expect(rotated.accounts[0]).toMatchObject({ refreshToken: "rt-rotated", accessToken: "at-refreshed", exchangeStartedAt: null })
    } finally {
      proxy.chatGpt!.release()
    }
  })

  it("fences both ChatGPT starts and keeps a redirect active before its listener is ready", async () => {
    const listening = Promise.withResolvers<void>()
    const listener = Promise.withResolvers<null>()
    __setChatGptLoginListenOverride(() => { listening.resolve(); return listener.promise })
    const proxy = await server("owned")
    const signInFence = (method: "GET" | "POST" = "GET") => proxy.app.fetch(new Request("http://localhost/drain/sign-ins", {
      method,
      body: method === "POST" ? JSON.stringify({ fenceId: crypto.randomUUID() }) : undefined,
    }), { incoming: { socket: { remoteAddress: "127.0.0.1" } } })
    const starting = post(proxy.app, "/profiles/chatgpt/connect/start", {})
    try {
      await awaitGatewayEvent(listening.promise, "redirect sign-in reaching its listener")
      const fence = await signInFence("POST")
      expect(fence.status).toBe(200)
      expect(await fence.json()).toMatchObject({ activeSignIns: 1 })
      for (const mode of ["start", "device"]) {
        const denied = await post(proxy.app, `/profiles/chatgpt/connect/${mode}`, {})
        expect(denied.status).toBe(409)
        expect(await denied.json()).toMatchObject({ code: "sign_in_fenced" })
      }
      listener.resolve(null)
      const { connectId } = await (await starting).json() as { connectId: string }
      expect(await (await post(proxy.app, "/profiles/chatgpt/connect/cancel", { connectId })).json()).toEqual({ cancelled: true })
      expect(await (await signInFence()).json()).toMatchObject({ activeSignIns: 0, earliestExpiryAt: null })
      for (const lost of [
        await proxy.app.fetch(new Request("http://localhost/profiles/chatgpt/connect/status?connectId=lost")),
        await post(proxy.app, "/profiles/chatgpt/connect/complete", { connectId: "lost", url: "code=c&state=s" }),
      ]) {
        expect(lost.status).toBe(410)
        expect(await lost.json()).toMatchObject({ code: "expired_login", error: expect.stringContaining("Profiles") })
      }
    } finally {
      listener.resolve(null)
      await starting
      proxy.beginDrain?.()
    }
  })

  it("announces the redirect listener to a command hook and finishes the sign-in through /callback/<id>", async () => {
    const commandInputs: string[] = []
    const hookLogs: string[] = []
    const closedCommand = Promise.withResolvers<string>()
    const releaseClosedCommand = Promise.withResolvers<void>()
    process.env.MERIDIAN_HOOK_COMMAND = "test-oauth-relay"
    process.env.MERIDIAN_PUBLIC_URL = "https://meridian.example/"
    const proxy = await hookDispatcherTestOverrides.run({
      spawnImpl: (_command, { env }) => fakeHookCommand("\u001b[32mlaptop:\u001b[0m\tforwarding 127.0.0.1:1455\nextra line\n", stdin => {
        commandInputs.push(stdin)
        if (env?.MERIDIAN_HOOK_EVENT === "oauth.callback.closed") closedCommand.resolve(stdin)
      }, env?.MERIDIAN_HOOK_EVENT === "oauth.callback.closed" ? releaseClosedCommand.promise : undefined),
      log: line => { hookLogs.push(line) },
    }, () => server("owned"))
    await proxy.chatGpt!.acquire()
    try {
      const startedRes = await post(proxy.app, "/profiles/chatgpt/connect/start", {})
      expect(startedRes.status).toBe(200)
      const started = await startedRes.json() as { connectId: string; authorizeUrl: string; announcements: unknown[]; expiresAt: number }
      // What the command printed stays in the log; the response carries its status.
      expect(started.announcements).toEqual([{ target: "command MERIDIAN_HOOK_COMMAND", ok: true, detail: "exit 0" }])
      expect(JSON.stringify(started)).not.toContain("laptop")
      expect(hookLogs[0]).toContain("(said: laptop: forwarding 127.0.0.1:1455)")
      expect(commandInputs).toHaveLength(1)
      const [listeningInput = ""] = commandInputs
      const listening = JSON.parse(listeningInput) as { callback: { id: string } }
      const redirect = { host: "127.0.0.1", port: 1455, path: "/auth/callback", url: "http://127.0.0.1:1455/auth/callback" }
      expect(listening).toMatchObject({
        version: 1, event: "oauth.callback.listening",
        callback: { provider: "chatgpt", redirect, localListener: false, expiresAtMs: started.expiresAt, expiresAt: new Date(started.expiresAt).toISOString() },
      })
      const id = listening.callback.id
      expect(typeof id).toBe("string")
      const callback = { id, provider: "chatgpt", redirect, url: `https://meridian.example/callback/${id}` }
      expect(listening).toHaveProperty("callback.url", callback.url)
      const state = new URL(started.authorizeUrl).searchParams.get("state")
      if (!state) throw new Error("The authorization URL has no state")
      expect(listeningInput).not.toContain(state)

      const code = "one-time"
      const callbackRequest = (id: string, code: string) => {
        const url = new URL(`/callback/${id}${redirect.path}`, "http://localhost")
        url.search = new URLSearchParams({ code, state }).toString()
        return new Request(url.toString())
      }
      const unknown = await proxy.app.fetch(callbackRequest("not-an-id", code))
      expect(unknown.status).toBe(410)
      expect(await unknown.text()).toContain("Profiles")
      expect(codeExchanges).toBe(0)

      const relayed = await awaitGatewayEvent(
        Promise.resolve(proxy.app.fetch(callbackRequest(callback.id, code))),
        "the relayed response while the closure command is still running",
      )
      expect(relayed.status).toBe(200)
      expect(relayed.headers.get("cache-control")).toBe("no-store")
      expect(await relayed.text()).toContain("is connected to Meridian")
      expect(codeExchanges).toBe(1)
      expect(commandInputs).toHaveLength(1)
      releaseClosedCommand.resolve()
      const closedInput = await awaitGatewayEvent(closedCommand.promise, "the oauth.callback.closed command to finish")
      expect(commandInputs).toHaveLength(2)
      expect(JSON.parse(closedInput)).toMatchObject({ version: 1, event: "oauth.callback.closed", callback: { ...callback, reason: "completed" } })
      expect(closedInput).not.toContain(state)
      expect(closedInput).not.toContain(code)

      const status = await (await proxy.app.fetch(new Request(`http://localhost/profiles/chatgpt/connect/status?connectId=${started.connectId}`))).json()
      expect(status).toMatchObject({ status: "completed", accountUserId: "user-9__workspace-9" })

      const replay = await proxy.app.fetch(callbackRequest(callback.id, "again"))
      expect(replay.status).toBe(410)
      expect(codeExchanges).toBe(1)
    } finally {
      releaseClosedCommand.resolve()
      proxy.beginDrain?.()
      proxy.chatGpt!.release()
      delete process.env.MERIDIAN_HOOK_COMMAND
      delete process.env.MERIDIAN_PUBLIC_URL
    }
  }, 30_000)

  it("keeps hook settings behind validation and names every target by a fixed label only", async () => {
    process.env.MERIDIAN_HOOK_COMMAND = "TOKEN=secret-value /opt/bin/vibeterm-oauth-relay --flag"
    const proxy = await server("owned")
    try {
      const put = (body: unknown) => hookRoute(proxy.app, "PUT", "/settings/api/hooks", body)
      expect((await put({ hooks: { webhooks: [{ url: "ftp://x" }] } })).status).toBe(400)
      expect((await put({ publicUrl: "https://u:p@host.example" })).status).toBe(400)
      expect((await put({ hooks: { webhooks: [{ url: "https://hooks.example/a" }] }, publicUrl: "https://meridian.example/" })).status).toBe(200)
      const text = await (await hookRoute(proxy.app, "GET", "/settings/api/hooks")).text()
      expect(text).not.toContain("secret-value")
      expect(text).not.toContain("oauth-relay")
      expect(JSON.parse(text)).toMatchObject({
        saved: { webhooks: [{ url: "https://hooks.example/a" }] },
        environment: { webhook: null, command: "command MERIDIAN_HOOK_COMMAND" },
        publicUrl: { saved: "https://meridian.example", env: null, effective: "https://meridian.example" },
      })
      expect((await put({ hooks: {}, publicUrl: null })).status).toBe(200)
      expect(getSetting("publicUrl")).toBeUndefined()
    } finally {
      delete process.env.MERIDIAN_HOOK_COMMAND
    }
  })

  it("never lets HTTP create, edit, remove, read or run a command target", async () => {
    const marker = join(dir, "command-ran")
    const proxy = await server("owned")
    try {
      saveSettings({ hooks: { commands: [{ command: `TOKEN=saved-secret touch '${marker}'`, events: ["oauth.callback.closed", "hooks.test"] }] } })
      const saved = getSetting("hooks")?.commands
      const put = (body: unknown) => hookRoute(proxy.app, "PUT", "/settings/api/hooks", body)
      expect((await put({ hooks: { commands: [] } })).status).toBe(403)
      expect((await put({ hooks: { webhooks: [], commands: [{ command: "true" }] } })).status).toBe(403)
      expect(getSetting("hooks")?.commands).toEqual(saved)
      // Saving webhooks, or nothing, keeps the operator's commands.
      expect((await put({ hooks: { webhooks: [{ url: "https://hooks.example/b" }] } })).status).toBe(200)
      expect((await put({ hooks: {} })).status).toBe(200)
      expect(getSetting("hooks")?.commands).toEqual(saved)

      const listed = await (await hookRoute(proxy.app, "GET", "/settings/api/hooks")).text()
      expect(listed).not.toContain("saved-secret")
      expect(listed).not.toContain(marker)
      expect(JSON.parse(listed).commands).toEqual([{ target: "command #1", events: ["oauth.callback.closed", "hooks.test"] }])

      // The test action reaches webhooks only, even a command that lists hooks.test.
      const tested = await (await hookRoute(proxy.app, "POST", "/settings/api/hooks/test")).json() as { deliveries: unknown[] }
      expect(tested.deliveries).toEqual([])
      expect(existsSync(marker)).toBe(false)

      // Writers of other settings cannot set hooks either.
      for (const path of ["/settings/api/routing", "/settings/api/telemetry"]) {
        await proxy.app.fetch(new Request(`http://localhost${path}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ hooks: { commands: [{ command: "true" }] }, publicUrl: "https://elsewhere.example" }),
        }))
      }
      expect(getSetting("hooks")?.commands).toEqual(saved)
      expect(getSetting("publicUrl")).toBeUndefined()
    } finally {
      saveSettings({ hooks: undefined })
    }
  })

  it("answers hook settings only to a management client", async () => {
    const proxy = await server("owned")
    const attempt = (headers: Record<string, string>, peer: string | undefined) => Promise.all([
      proxy.app.fetch(new Request("http://127.0.0.1/settings/api/hooks", { headers }), peer ? { incoming: { socket: { remoteAddress: peer } } } : undefined),
      proxy.app.fetch(new Request("http://127.0.0.1/settings/api/hooks", { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ publicUrl: "https://elsewhere.example" }) }), peer ? { incoming: { socket: { remoteAddress: peer } } } : undefined),
      proxy.app.fetch(new Request("http://127.0.0.1/settings/api/hooks/test", { method: "POST", headers }), peer ? { incoming: { socket: { remoteAddress: peer } } } : undefined),
    ]).then(responses => responses.map(response => response.status))
    try {
      // No API key configured: only this machine, at its loopback address.
      expect(await attempt({ host: "127.0.0.1:3456" }, "127.0.0.1")).toEqual([200, 200, 200])
      expect(await attempt({ host: "localhost:3456" }, "::1")).toEqual([200, 200, 200])
      expect(await attempt({ host: "127.0.0.1:3456" }, "192.168.1.20")).toEqual([403, 403, 403])
      expect(await attempt({ host: "127.0.0.1:3456" }, undefined)).toEqual([403, 403, 403])
      expect(await attempt({ host: "meridian.example" }, "127.0.0.1")).toEqual([403, 403, 403])
      expect(await attempt({ host: "127.0.0.1:3456", "x-forwarded-for": "203.0.113.9" }, "127.0.0.1")).toEqual([403, 403, 403])
      expect(await attempt({ host: "127.0.0.1:3456", origin: "https://elsewhere.example" }, "127.0.0.1")).toEqual([403, 403, 403])
      saveSettings({ publicUrl: undefined })

      // With a key, the key is the authentication, from anywhere it is served.
      process.env.MERIDIAN_API_KEY = "test-management-key"
      process.env.MERIDIAN_ALLOWED_HOSTS = "meridian.example"
      expect(await attempt({ host: "meridian.example" }, "192.168.1.20")).toEqual([401, 401, 401])
      expect(await attempt({ host: "meridian.example", "x-api-key": "test-management-key" }, "192.168.1.20")).toEqual([200, 200, 200])
      expect(await attempt({ host: "meridian.example", "x-api-key": "test-management-key", origin: "https://elsewhere.example" }, "192.168.1.20")).toEqual([403, 403, 403])
    } finally {
      delete process.env.MERIDIAN_API_KEY
      delete process.env.MERIDIAN_ALLOWED_HOSTS
      saveSettings({ publicUrl: undefined })
    }
  })

  it("signs a seat in by device code under the name typed for it, keeping the derived id as an alias", async () => {
    const seatId = "user-9__workspace-9"
    const deviceRequested = Promise.withResolvers<void>()
    const deviceReply = Promise.withResolvers<Response>()
    const firstPoll = Promise.withResolvers<void>()
    const nextPollReply = Promise.withResolvers<Response>()
    const exchangeRequested = Promise.withResolvers<void>()
    const releaseExchange = Promise.withResolvers<void>()
    let devicePolls = 0
    const serve = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
        deviceRequested.resolve()
        return deviceReply.promise
      }
      if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
        if (++devicePolls === 1) {
          firstPoll.resolve()
          return new Response(null, { status: 403 })
        }
        return nextPollReply.promise
      }
      if (url === TOKEN_URL && new URLSearchParams(String(init?.body)).get("grant_type") === "authorization_code") {
        exchangeRequested.resolve()
        await releaseExchange.promise
      }
      return serve(input, init)
    }) as typeof fetch

    const proxy = await server("owned")
    const { chatGpt } = proxy
    if (!chatGpt) throw new Error("Expected the owned ChatGPT gateway")
    await chatGpt.acquire()
    const signInFence = (method: "GET" | "POST" = "GET") => proxy.app.fetch(new Request("http://localhost/drain/sign-ins", {
      method,
      body: method === "POST" ? JSON.stringify({ fenceId: crypto.randomUUID() }) : undefined,
    }), { incoming: { socket: { remoteAddress: "127.0.0.1" } } })
    const signInCompleted = Promise.withResolvers<void>()
    const reportError = console.error.bind(console)
    const signInLog = spyOn(console, "error").mockImplementation((...args) => {
      const [line] = args
      // This log follows both the store write and the login's state transition.
      if (typeof line === "string" && line.startsWith(`[chatgpt] account ${seatId} `) && line.endsWith(" (device code)")) {
        signInCompleted.resolve()
      }
      reportError(...args)
    })
    let pendingConnectId: string | undefined
    try {
      const refused = await post(proxy.app, "/profiles/chatgpt/connect/device", { name: "Not Valid!" })
      expect(refused.status).toBe(400)
      expect(await refused.json()).toMatchObject({ code: "invalid_profile_id" })

      const starting = post(proxy.app, "/profiles/chatgpt/connect/device", { name: "work-pro" })
      await awaitGatewayEvent(deviceRequested.promise, "device-code request to start")
      expect(await (await signInFence("POST")).json()).toMatchObject({ activeSignIns: 1 })
      deviceReply.resolve(Response.json({ device_auth_id: "dev-9", user_code: "WXYZ-0001", interval: "0" }))
      const startedRes = await starting
      expect(startedRes.status).toBe(200)
      const started = await startedRes.json() as { connectId: string; userCode: string; verificationUrl: string }
      pendingConnectId = started.connectId
      expect(started).toMatchObject({ userCode: "WXYZ-0001", verificationUrl: "https://auth.openai.com/codex/device" })
      const statusUrl = new URL("/profiles/chatgpt/connect/status", "http://localhost")
      statusUrl.searchParams.set("connectId", started.connectId)
      const getStatus = () => proxy.app.fetch(new Request(statusUrl.toString()))

      await awaitGatewayEvent(firstPoll.promise, "the first device token request")
      const pending = await getStatus()
      expect(pending.status).toBe(200)
      expect(await pending.json()).toMatchObject({ status: "waiting" })
      expect(await (await signInFence()).json()).toMatchObject({ activeSignIns: 1 })
      expect(codeExchanges).toBe(0)
      expect(existsSync(storePath)).toBe(false)

      nextPollReply.resolve(Response.json({ authorization_code: "auth-9", code_challenge: "c", code_verifier: "v" }))
      await awaitGatewayEvent(exchangeRequested.promise, "device authorization-code exchange")
      expect(await (await signInFence()).json()).toMatchObject({ activeSignIns: 1 })
      releaseExchange.resolve()
      await awaitGatewayEvent(signInCompleted.promise, "device sign-in to settle")
      pendingConnectId = undefined
      const status = await getStatus()
      expect(status.status).toBe(200)
      expect(await status.json()).toMatchObject({ status: "completed", accountUserId: seatId })
      expect(devicePolls).toBe(2)
      expect(codeExchanges).toBe(1)
      const stored = JSON.parse(readFileSync(storePath, "utf8")) as { accounts: Array<Record<string, unknown>> }
      expect(stored.accounts).toEqual([expect.objectContaining({
        accountUserId: seatId, accessToken: signedIn, refreshToken: "rt-signed-in", exchangeStartedAt: null,
      })])
      expect(await (await signInFence()).json()).toMatchObject({ activeSignIns: 0, earliestExpiryAt: null })

      const list = await (await proxy.app.fetch(new Request("http://localhost/profiles/list"))).json() as { profiles: Array<{ id: string; seat?: string; aliases?: string[] }> }
      const seat = list.profiles.find(p => p.seat === seatId)
      expect(seat?.id).toBe("work-pro")
      expect(seat?.aliases).toContain("fresh-pace-9")
    } finally {
      deviceReply.resolve(new Response(null, { status: 404 }))
      releaseExchange.resolve()
      signInLog.mockRestore()
      try {
        if (pendingConnectId) await post(proxy.app, "/profiles/chatgpt/connect/cancel", { connectId: pendingConnectId })
      } finally {
        proxy.beginDrain?.()
        nextPollReply.resolve(new Response(null, { status: 410 }))
        await chatGpt.settle()
        chatGpt.release()
      }
    }
  }, 30_000)

  it("signs a dead seat in again from its card under the same name, and refuses a sign-in as another seat", async () => {
    const proxy = await server("owned")
    await proxy.chatGpt!.acquire()
    const signIn = async (body: Record<string, unknown>) => {
      const started = await (await post(proxy.app, "/profiles/chatgpt/connect/start", body)).json() as { connectId: string; authorizeUrl: string }
      const state = new URL(started.authorizeUrl).searchParams.get("state")
      return post(proxy.app, "/profiles/chatgpt/connect/complete", { connectId: started.connectId, url: `?code=c&state=${state}` })
    }
    const listed = async () => (await (await proxy.app.fetch(new Request("http://localhost/profiles/list"))).json() as {
      profiles: Array<{ id: string; seat?: string; aliases?: string[]; unavailable?: string | null }>
    }).profiles
    try {
      expect((await signIn({ name: "work-pro" })).status).toBe(200)
      const stored = () => JSON.parse(readFileSync(storePath, "utf8")) as { version: number; accounts: Array<Record<string, unknown>> }
      const doc = stored()
      doc.accounts.push({ ...doc.accounts[0], accountUserId: "user-1__ws-1", accountId: "ws-1", email: "other@example.test", refreshToken: "rt-other" })
      // A refresh that died mid-exchange leaves the seat needing a login once its access has run out, as on the live host.
      Object.assign(doc.accounts[0]!, { exchangeStartedAt: 1, expiresAt: 1 })
      writeFileSync(storePath, JSON.stringify(doc))
      expect((await listed()).find(p => p.id === "work-pro")?.unavailable).toBe("requires_reauth")
      const other = (await listed()).find(p => p.seat === "user-1__ws-1")!

      const unknown = await post(proxy.app, "/profiles/chatgpt/connect/start", { profile: "no-such-seat" })
      expect(unknown.status).toBe(404)
      expect(await unknown.json()).toMatchObject({ code: "unknown_profile" })

      const wrong = await signIn({ profile: other.id })
      expect(wrong.status).toBe(409)
      const refusal = await wrong.json() as { code: string; error: string }
      expect(refusal.code).toBe("wrong_account")
      expect(refusal.error).toContain("fresh@example.test")
      expect(refusal.error).toContain(other.id)
      expect(stored().accounts.find(a => a.accountUserId === "user-1__ws-1")).toMatchObject({ refreshToken: "rt-other", email: "other@example.test" })

      const again = await signIn({ profile: "work-pro" })
      expect(again.status).toBe(200)
      expect(await again.json()).toEqual({ success: true, seat: "user-9__workspace-9", email: "fresh@example.test" })
      expect(stored().accounts.map(a => [a.accountUserId, a.exchangeStartedAt])).toEqual([["user-9__workspace-9", null], ["user-1__ws-1", null]])
      const seat = (await listed()).find(p => p.seat === "user-9__workspace-9")!
      expect(seat).toMatchObject({ id: "work-pro", unavailable: null })
      expect(seat.aliases).toContain("fresh-pace-9")
    } finally {
      proxy.chatGpt!.release()
    }
  })

  it("removes an owned seat: credentials, name, order, exclusions and credits override go; the active pointer moves on", async () => {
    mkdirSync(storeDir, { recursive: true, mode: 0o700 })
    const stored = (n: number, extra: Record<string, unknown> = {}) => ({
      accountUserId: `user-${n}__workspace-${n}`, accountId: `workspace-${n}`, email: `s${n}@example.test`,
      refreshToken: `rt-${n}`, accessToken: signedIn, expiresAt: NOW + 3_600_000, tokenRotatedAt: NOW, exchangeStartedAt: null, ...extra,
    })
    // Seat 1's refresh died mid-exchange: removing a seat that needs a login must work too.
    const freeToken = `${part({ alg: "none" })}.${part({
      exp: Math.floor(NOW / 1000) + 3600,
      "https://api.openai.com/auth": { chatgpt_account_id: "workspace-2", chatgpt_account_user_id: "user-2__workspace-2", chatgpt_plan_type: "free" },
    })}.sig`
    writeFileSync(storePath, JSON.stringify({ version: 1, accounts: [stored(0), stored(1, { exchangeStartedAt: 1 }), stored(2, { accessToken: freeToken })] }), { mode: 0o600 })
    saveSettings({
      chatGptProfileNames: { "user-0__workspace-0": "zero", "user-1__workspace-1": "dead-one" },
      chatGptProfileAliases: { "user-1__workspace-1": ["s1-kspace-1"] },
      profileOrder: ["dead-one", "two-x", "zero"],
      routingExcludedProfiles: ["s1-kspace-1"],
      chatGptActiveSeat: "user-1__workspace-1",
      chatgpt: { seatCreditsPolicy: { "user-1__workspace-1": "immediately", "user-0__workspace-0": "reserve" }, seatRenewalHours: { "user-1__workspace-1": 24, "user-0__workspace-0": 48 } },
    })
    const proxy = await server("owned")
    await proxy.chatGpt!.acquire()
    try {
      const listed = async () => (await (await proxy.app.fetch(new Request("http://localhost/profiles/list"))).json() as {
        activeProfiles?: { chatgpt: string | null }; profiles: Array<{ id: string; seat?: string; planTier?: string | null }>
      })
      const seat2 = (await listed()).profiles.find(p => p.seat === "user-2__workspace-2")!.id
      saveSettings({ profileOrder: ["dead-one", seat2, "zero"] })

      const res = await post(proxy.app, "/profiles/chatgpt/remove", { profile: "s1-kspace-1" })
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ success: true, profile: "dead-one", provider: "chatgpt", activeProfile: "zero" })

      const doc = JSON.parse(readFileSync(storePath, "utf8")) as { accounts: Array<{ accountUserId: string }> }
      expect(doc.accounts.map(a => a.accountUserId)).toEqual(["user-0__workspace-0", "user-2__workspace-2"])
      expect(getSetting("chatGptProfileNames")).toEqual({ "user-0__workspace-0": "zero" })
      expect(getSetting("chatGptProfileAliases")).toEqual({})
      expect(getSetting("profileOrder")).toEqual([seat2, "zero"])
      expect(getSetting("routingExcludedProfiles")).toEqual([])
      expect(getSetting("chatGptActiveSeat")).toBe("user-0__workspace-0")
      expect(getSetting("chatgpt")?.seatCreditsPolicy).toEqual({ "user-0__workspace-0": "reserve" })
      expect(getSetting("chatgpt")?.seatRenewalHours).toEqual({ "user-0__workspace-0": 48 })
      const after = await listed()
      expect(after.profiles.map(p => p.id)).toEqual(["zero", seat2])
      expect(after.activeProfiles?.chatgpt).toBe("zero")
      expect((await post(proxy.app, "/profiles/chatgpt/remove", { profile: "dead-one" })).status).toBe(404)

      expect(after.profiles.find(p => p.id === seat2)).toMatchObject({ planTier: "free" })
      // The paid successor goes too, so the pointer falls to the free seat, the only one left.
      expect((await post(proxy.app, "/profiles/chatgpt/remove", { profile: "zero" })).status).toBe(200)
      expect(getSetting("chatGptActiveSeat")).toBe("user-2__workspace-2")
      expect(getSetting("chatgpt")?.seatCreditsPolicy).toEqual({})
      expect(getSetting("chatgpt")?.seatRenewalHours).toEqual({})
      expect(tokenCalls).toBe(0)

      const settings = async () => (await (await proxy.app.fetch(new Request("http://localhost/settings/api/chatgpt"))).json() as { features: { freeSeatOrder: string } }).features
      expect((await settings()).freeSeatOrder).toBe("before-credits")
      const patch = (body: unknown) => proxy.app.fetch(new Request("http://localhost/settings/api/chatgpt", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }))
      expect((await patch({ freeSeatOrder: "sometimes" })).status).toBe(400)
      expect((await patch({ freeSeatOrder: "after-credits" })).status).toBe(200)
      expect((await settings()).freeSeatOrder).toBe("after-credits")
      const entry = (await listed()).profiles[0] as Record<string, unknown>
      expect(entry).toHaveProperty("planTier")
      expect(entry).toHaveProperty("freeSeatDeferred")
    } finally {
      proxy.chatGpt!.release()
    }
  })

  it("renews a seat no work is sent to, so its token never runs out and it is never listed as logged out", async () => {
    mkdirSync(storeDir, { recursive: true, mode: 0o700 })
    const day = 24 * 3_600_000
    const token = (issuedAt: number) => `${part({ alg: "none" })}.${part({
      iat: Math.floor(issuedAt / 1000),
      exp: Math.floor((issuedAt + 10 * day) / 1000),
      "https://api.openai.com/auth": { chatgpt_account_id: "workspace-7", chatgpt_account_user_id: "user-7__workspace-7" },
    })}.sig`
    // Renewed ten days and two hours ago by a batch no request followed, as the four live seats were.
    const issuedAt = NOW - 10 * day - 2 * 3_600_000
    writeFileSync(storePath, JSON.stringify({ version: 1, accounts: [{
      accountUserId: "user-7__workspace-7", accountId: "workspace-7", email: "idle@example.test",
      refreshToken: "rt-idle", accessToken: token(issuedAt), expiresAt: issuedAt + 10 * day,
      tokenRotatedAt: issuedAt, exchangeStartedAt: null,
    }] }), { mode: 0o600 })
    let refreshes = 0
    const serve = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === TOKEN_URL && new URLSearchParams(String(init?.body)).get("grant_type") === "refresh_token") {
        refreshes++
        return Response.json({ access_token: token(Date.now()), refresh_token: "rt-renewed", expires_in: 10 * 86_400 })
      }
      return serve(input, init)
    }) as typeof fetch
    const proxy = await server("owned")
    await proxy.chatGpt!.acquire()
    try {
      // /v1/usage/quota/all waits for the usage read that /profiles/list only reports.
      const idle = async () => {
        await proxy.app.fetch(new Request("http://localhost/v1/usage/quota/all"))
        const list = await (await proxy.app.fetch(new Request("http://localhost/profiles/list"))).json() as {
          profiles: Array<{ seat?: string; loggedIn: boolean; tokenState?: string; accessTokenExpiresAt?: number | null }>
        }
        return list.profiles.find(p => p.seat === "user-7__workspace-7")!
      }
      expect(await idle()).toMatchObject({ loginState: "unverified", loggedIn: null, tokenState: "expired" })

      expect(await proxy.chatGpt!.renewDue()).toBe(true)
      expect(refreshes).toBe(1)
      const renewed = await idle()
      expect(renewed).toMatchObject({ loggedIn: true, tokenState: "ok" })
      expect(renewed.accessTokenExpiresAt).toBeGreaterThan(Date.now() + 9 * day)
      expect(JSON.parse(readFileSync(storePath, "utf8")).accounts[0]).toMatchObject({ refreshToken: "rt-renewed", exchangeStartedAt: null })

      // Not due again for eight days.
      expect(await proxy.chatGpt!.renewDue()).toBe(false)
      expect(refreshes).toBe(1)
    } finally {
      proxy.chatGpt!.release()
    }
  })

  // Read while its renewal is out, a seat was listed as needing a sign-in, and
  // the record took that for a wiped credential: a logout and a recovery in
  // the same second, at every renewal.
  for (const ending of ["renewed", "refused"] as const) {
    it(`lists a seat as it was while its renewal is out, and records only what the exchange ${ending === "renewed" ? "did" : "refused"}`, async () => {
      mkdirSync(storeDir, { recursive: true, mode: 0o700 })
      const day = 24 * 3_600_000
      const seat = `user-8${ending}__workspace-8`
      const token = (issuedAt: number) => `${part({ alg: "none" })}.${part({
        iat: Math.floor(issuedAt / 1000),
        exp: Math.floor((issuedAt + 10 * day) / 1000),
        "https://api.openai.com/auth": { chatgpt_account_id: "workspace-8", chatgpt_account_user_id: seat },
      })}.sig`
      const issuedAt = NOW - 9 * day
      const initialCredentials = { refreshToken: "rt-busy", accessToken: token(issuedAt) }
      writeFileSync(storePath, JSON.stringify({ version: 1, accounts: [{
        accountUserId: seat, accountId: "workspace-8", email: "busy@example.test",
        ...initialCredentials, expiresAt: issuedAt + 10 * day,
        tokenRotatedAt: issuedAt, exchangeStartedAt: null,
      }] }), { mode: 0o600 })
      const storedSeat = () => (JSON.parse(readFileSync(storePath, "utf8")) as { accounts: Array<Record<string, unknown>> }).accounts[0]
      const started = Promise.withResolvers<void>()
      const reply = Promise.withResolvers<Response>()
      const serve = globalThis.fetch
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        if (url === TOKEN_URL && new URLSearchParams(String(init?.body)).get("grant_type") === "refresh_token") {
          started.resolve()
          return reply.promise
        }
        return serve(input, init)
      }) as typeof fetch
      const proxy = await server("owned")
      const { chatGpt } = proxy
      if (!chatGpt) throw new Error("Expected the owned ChatGPT gateway")
      await chatGpt.acquire()
      let pass: Promise<boolean> | undefined
      try {
        const listed = async () => {
          await proxy.app.fetch(new Request("http://localhost/v1/usage/quota/all"))
          const list = await (await proxy.app.fetch(new Request("http://localhost/profiles/list"))).json() as {
            profiles: Array<{ seat?: string; loggedIn: boolean; tokenState?: string; signInBy?: number | null; firstUnauthedAt?: number | null; renewals?: unknown[] }>
          }
          return list.profiles.find(p => p.seat === seat)
        }
        expect(await listed()).toMatchObject({ loggedIn: true, tokenState: "ok" })

        pass = chatGpt.renewDue()
        await awaitGatewayEvent(Promise.race([
          started.promise,
          pass.then(() => { throw new Error("Renewal ended without reaching the token endpoint") }),
        ]), "the renewal token request")
        const stamped = storedSeat()
        expect(stamped).toMatchObject({ ...initialCredentials, exchangeStartedAt: expect.any(Number) })
        expect(await awaitGatewayEvent(listed(), "the profile listing during renewal")).toMatchObject({ loggedIn: true, tokenState: "ok", renewals: [] })

        if (ending === "renewed") {
          const renewedToken = token(Date.now())
          reply.resolve(Response.json({ access_token: renewedToken, refresh_token: "rt-renewed", expires_in: 10 * 86_400 }))
          expect(await pass).toBe(true)
          expect(await listed()).toMatchObject({ loggedIn: true, tokenState: "ok", renewals: [{ outcome: "rotated" }] })
          expect(storedSeat()).toMatchObject({ accessToken: renewedToken, refreshToken: "rt-renewed", exchangeStartedAt: null })
        } else {
          reply.resolve(Response.json({ error: { code: "refresh_token_reused" } }, { status: 401 }))
          expect(await pass).toBe(false)
          const after = await listed()
          // Still serving: its access token is good for another day.
          expect(after).toMatchObject({ loggedIn: true, tokenState: "ok", signInBy: issuedAt + 10 * day, renewalRequiredSoon: true,
            firstUnauthedAt: stamped?.exchangeStartedAt, unauthedReason: "refresh_rejected" })
          const answer = await proxy.app.fetch(responses({ model: "gpt-6.2-sol", input: "hi", stream: true }))
          expect(answer.status).toBe(200)
          await answer.text()
          const exported = async () => (await (await proxy.app.fetch(new Request("http://127.0.0.1/profiles/access-tokens", {
            headers: { host: "127.0.0.1:3456", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() } }), LOOPBACK_PEER)).json() as { chatgpt: Array<{ accountUserId: string }> }).chatgpt
          expect(await exported()).toMatchObject([{ accountUserId: seat }])
          // Once chatgpt.com refuses that token the seat is closed here, and no other machine gets it.
          respond = () => Response.json({ error: { message: "expired" } }, { status: 401 })
          expect((await proxy.app.fetch(responses({ model: "gpt-6.2-sol", input: "hi", stream: true }))).status).toBe(401)
          expect(await listed()).toMatchObject({ loggedIn: false, tokenState: "requires_reauth", signInBy: null, renewalRequiredSoon: false })
          expect(await exported()).toEqual([])
          expect(after?.renewals).toEqual([{ at: expect.any(Number), outcome: "refused", cause: "refresh token already used" }])
          expect(storedSeat()).toMatchObject({ ...initialCredentials, exchangeStartedAt: stamped?.exchangeStartedAt })
        }
      } finally {
        reply.resolve(new Response(null, { status: 503 }))
        await Promise.allSettled([pass])
        chatGpt.release()
      }
    }, 30_000)
  }

  // chatgpt.com refused the access token of a seat whose refresh token was
  // still good, and the seat sat logged out for hours until somebody pressed
  // Renew now. Meridian renews it on its own now.
  it("renews a seat whose access token chatgpt.com refused, and lists it logged in again", async () => {
    mkdirSync(storeDir, { recursive: true, mode: 0o700 })
    const day = 24 * 3_600_000
    const seat = "user-6__workspace-6"
    const token = (issuedAt: number) => `${part({ alg: "none" })}.${part({
      iat: Math.floor(issuedAt / 1000),
      exp: Math.floor((issuedAt + 10 * day) / 1000),
      "https://api.openai.com/auth": { chatgpt_account_id: "workspace-6", chatgpt_account_user_id: seat },
    })}.sig`
    const issuedAt = NOW - day
    const refusedToken = token(issuedAt)
    writeFileSync(storePath, JSON.stringify({ version: 1, accounts: [{
      accountUserId: seat, accountId: "workspace-6", email: "refused@example.test",
      refreshToken: "rt-good", accessToken: refusedToken, expiresAt: issuedAt + 10 * day,
      tokenRotatedAt: issuedAt, exchangeStartedAt: null,
    }] }), { mode: 0o600 })
    wham = (_url, authorization) => authorization === `Bearer ${refusedToken}` ? new Response("{}", { status: 401 }) : undefined
    let refreshes = 0
    const serve = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === TOKEN_URL && new URLSearchParams(String(init?.body)).get("grant_type") === "refresh_token") {
        refreshes++
        return Response.json({ access_token: token(Date.now()), refresh_token: "rt-renewed", expires_in: 10 * 86_400 })
      }
      return serve(input, init)
    }) as typeof fetch
    const proxy = await server("owned")
    await proxy.chatGpt!.acquire()
    try {
      const listed = async () => {
        await proxy.app.fetch(new Request("http://localhost/v1/usage/quota/all"))
        const list = await (await proxy.app.fetch(new Request("http://localhost/profiles/list"))).json() as {
          profiles: Array<{ seat?: string; loggedIn: boolean; tokenState?: string; renewalRetryAt?: number | null }>
        }
        return list.profiles.find(p => p.seat === seat)!
      }
      const refusedAt = Date.now()
      const before = await listed()
      expect(before).toMatchObject({ loggedIn: false, tokenState: "refused" })
      expect(before.renewalRetryAt).toBeGreaterThanOrEqual(refusedAt)
      expect(before.renewalRetryAt).toBeLessThanOrEqual(Date.now())

      expect(await proxy.chatGpt!.renewDue()).toBe(true)
      expect(refreshes).toBe(1)
      const after = await listed()
      expect(after).toMatchObject({ loggedIn: true, tokenState: "ok" })
      expect(after.renewalRetryAt ?? null).toBeNull()
    } finally {
      proxy.chatGpt!.release()
    }
  })

  it("cancels a pending sign-in on request, so its code can no longer be spent", async () => {
    const proxy = await server("owned")
    await proxy.chatGpt!.acquire()
    try {
      const started = await (await post(proxy.app, "/profiles/chatgpt/connect/start", {})).json() as { connectId: string; authorizeUrl: string }
      const cancelled = await post(proxy.app, "/profiles/chatgpt/connect/cancel", { connectId: started.connectId })
      expect(await cancelled.json()).toEqual({ cancelled: true })
      const state = new URL(started.authorizeUrl).searchParams.get("state")
      const late = await post(proxy.app, "/profiles/chatgpt/connect/complete", {
        connectId: started.connectId, url: `http://127.0.0.1:1455/auth/callback?code=late&state=${state}`,
      })
      expect(late.status).not.toBe(200)
      expect(codeExchanges).toBe(0)
      expect(existsSync(storePath)).toBe(false)
    } finally {
      proxy.chatGpt!.release()
    }
  })

  it("refuses a ChatGPT change from a foreign page, and takes one from its own pages and the CLI", async () => {
    const proxy = await server("owned")
    await proxy.chatGpt!.acquire()
    try {
      const send = (method: string, path: string, origin?: string) => proxy.app.fetch(new Request(`http://localhost${path}`, {
        method, headers: { "content-type": "text/plain", ...(origin ? { origin } : {}) }, body: JSON.stringify({}),
      }))
      const changes: Array<[string, string]> = [
        ["POST", "/profiles/chatgpt/connect/start"], ["POST", "/profiles/chatgpt/connect/device"],
        ["POST", "/profiles/chatgpt/connect/cancel"], ["POST", "/profiles/chatgpt/connect/complete"],
        ["POST", "/profiles/chatgpt/refresh"], ["POST", "/profiles/chatgpt/remove"],
        ["PATCH", "/settings/api/chatgpt"], ["DELETE", "/settings/api/chatgpt"],
      ]
      for (const origin of ["https://evil.example", "null", "http://localhost:9999", "not a url"]) {
        for (const [method, path] of changes) expect([method, path, origin, (await send(method, path, origin)).status]).toEqual([method, path, origin, 403])
      }
      expect(codeExchanges).toBe(0)
      expect((await send("POST", "/profiles/chatgpt/connect/start", "http://localhost")).status).toBe(200)
      expect((await send("POST", "/profiles/chatgpt/connect/start")).status).toBe(200)
    } finally {
      proxy.chatGpt!.release()
    }
  })

  it("serves an owned store read-only under MERIDIAN_CREDENTIALS_READONLY: no lease, no renewal, no sign-in", async () => {
    mkdirSync(storeDir, { recursive: true, mode: 0o700 })
    const seat = (n: number, expiresAt: number) => ({
      accountUserId: `user-${n}__workspace-${n}`, accountId: `workspace-${n}`, email: `s${n}@example.test`,
      refreshToken: `rt-${n}`, accessToken: signedIn, expiresAt, tokenRotatedAt: NOW, exchangeStartedAt: null,
    })
    const history = [{ at: NOW, outcome: "kept", expiresAt: NOW + 3_600_000 }]
    writeFileSync(storePath, JSON.stringify({ version: 1, accounts: [{ ...seat(0, Date.now() + 3_600_000), renewals: history }] }), { mode: 0o600 })
    const before = readFileSync(storePath, "utf8")
    saveSettings({ chatgpt: { seatRenewalHours: { "user-0__workspace-0": 6 } } })
    let refreshes = 0
    const serve = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === TOKEN_URL) refreshes++
      return serve(input, init)
    }) as typeof fetch
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    try {
      const proxy = await server("owned")
      await proxy.chatGpt!.acquire()
      expect(existsSync(`${storePath}.lock`)).toBe(false)
      expect(proxy.chatGpt!.isServing()).toBe(true)
      expect((await proxy.app.fetch(responses(LUNA))).status).toBe(200)
      expect(upstreamCalls.map(c => c.accountId)).toEqual(["workspace-0"])

      for (const path of ["/profiles/chatgpt/connect/start", "/profiles/chatgpt/connect/device", "/profiles/chatgpt/refresh", "/profiles/chatgpt/remove"]) {
        const res = await post(proxy.app, path, { profile: "s0-kspace-0" })
        expect([path, res.status]).toEqual([path, 403])
      }
      // Its own renewal interval long past, the seat is still not renewed here.
      expect(await proxy.chatGpt!.renewDue()).toBe(false)
      const listed = await (await proxy.app.fetch(new Request("http://localhost/profiles/list"))).json() as { profiles: Array<{ seat?: string; renewalHours?: number | null; renewals?: unknown[] }> }
      expect(listed.profiles.find(p => p.seat === "user-0__workspace-0")).toMatchObject({ renewalHours: 6, renewals: history })

      // A token the owner has not renewed is not renewed here either.
      writeFileSync(storePath, JSON.stringify({ version: 1, accounts: [seat(0, Date.now() - 1000)] }), { mode: 0o600 })
      expect((await proxy.app.fetch(responses(LUNA))).status).not.toBe(200)
      expect(refreshes).toBe(0)
      expect(upstreamCalls).toHaveLength(1)
      writeFileSync(storePath, before, { mode: 0o600 })
      proxy.chatGpt!.release()
    } finally {
      delete process.env.MERIDIAN_CREDENTIALS_READONLY
    }
  })

  it("redeems an owned seat's soonest-expiring banked reset from its card, once, and lifts its quota bench", async () => {
    mkdirSync(storeDir, { recursive: true, mode: 0o700 })
    const token = `${part({ alg: "none" })}.${part({
      exp: Math.floor(NOW / 1000) + 3600,
      "https://api.openai.com/auth": { chatgpt_account_id: "workspace-5", chatgpt_account_user_id: "user-5__workspace-5", chatgpt_user_id: "user-5", chatgpt_plan_type: "pro" },
    })}.sig`
    writeFileSync(storePath, JSON.stringify({ version: 1, accounts: [{
      accountUserId: "user-5__workspace-5", accountId: "workspace-5", email: "spent@example.test",
      refreshToken: "rt-5", accessToken: token, expiresAt: NOW + 3_600_000, tokenRotatedAt: NOW, exchangeStartedAt: null,
    }] }), { mode: 0o600 })
    const soon = NOW + 2 * 86_400_000
    const later = NOW + 5 * 86_400_000
    let credits = [
      { id: "c-later", status: "available", expires_at: new Date(later).toISOString() },
      { id: "c-soon", status: "available", expires_at: new Date(soon).toISOString() },
    ]
    let used = 100
    let refuse = false
    const consumed: unknown[] = []
    const serve = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === `${WHAM_PREFIX}rate-limit-reset-credits/consume`) {
        const body = JSON.parse(String(init?.body)) as { credit_id: string }
        consumed.push(body)
        if (refuse) return Response.json({ error: { code: "not_applicable" } }, { status: 400 })
        credits = credits.filter(c => c.id !== body.credit_id)
        used = 0
        return Response.json({ code: "ok", windows_reset: ["secondary"] })
      }
      if (url === `${WHAM_PREFIX}rate-limit-reset-credits`) return Response.json({ available_count: credits.length, credits })
      if (url === `${WHAM_PREFIX}usage`) {
        return Response.json({
          user_id: "user-5", account_id: "workspace-5", plan_type: "pro",
          rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 604_800, reset_at: Math.floor(NOW / 1000) + 4 * 86_400 } },
          rate_limit_reset_credits: { available_count: credits.length, applicable_available_count: used >= 100 ? 1 : 0 },
        })
      }
      return serve(input, init)
    }) as typeof fetch
    const proxy = await server("owned")
    await proxy.chatGpt!.acquire()
    try {
      await proxy.app.fetch(new Request("http://localhost/v1/usage/quota/all"))
      const list = await (await proxy.app.fetch(new Request("http://localhost/profiles/list"))).json() as { profiles: Array<{ id: string; seat?: string; resets?: unknown }> }
      const seat = list.profiles.find(p => p.seat === "user-5__workspace-5")!
      expect(seat.resets).toEqual({ available: 2, expiresAt: [soon, later] })

      const redeem = (id: string, origin?: string) => proxy.app.fetch(new Request(`http://localhost/profiles/${id}/chatgpt-resets/redeem`, { method: "POST", headers: origin ? { origin } : {} }))
      type Events = { events: Array<{ kind: string; profile: string; provider?: string; reset?: Record<string, unknown> }> }
      const events = async () => ((await (await proxy.app.fetch(new Request("http://localhost/profiles/events"))).json()) as Events).events.filter(e => e.kind.startsWith("reset_"))
      expect((await redeem(seat.id, "https://evil.example")).status).toBe(403)
      expect((await redeem("nobody")).status).toBe(404)
      expect(consumed).toHaveLength(0)
      expect(await events()).toEqual([])

      const res = await redeem(seat.id)
      expect(res.status).toBe(200)
      const body = await res.json() as Record<string, unknown>
      expect(body).toMatchObject({ profile: seat.id, result: "redeemed", expiresAt: soon, windowsReset: ["secondary"], remaining: 1 })
      expect(JSON.stringify(body)).not.toContain(token)
      expect(consumed).toEqual([{ credit_id: "c-soon", redeem_request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) }])
      expect((body.usage as { windows: Array<{ utilization: number }> }).windows[0]!.utilization).toBe(0)
      const ledger = JSON.parse(readFileSync(join(storeDir, "chatgpt-reset-ledger.json"), "utf8")) as { attempts: Array<{ outcome: string; trigger: string }> }
      expect(ledger.attempts.map(a => [a.trigger, a.outcome])).toEqual([["manual", "redeemed"]])
      expect(await events()).toEqual([expect.objectContaining({
        kind: "reset_redeemed", provider: "chatgpt", profile: seat.id,
        reset: { creditKey: body.creditKey, expiresAt: soon, trigger: "manual", earliestRedeemAt: null, outcome: "redeemed", error: null },
      })])
      expect(JSON.stringify(await events())).not.toContain("c-soon")

      refuse = true
      const refused = await redeem(seat.id)
      expect(refused.status).toBe(502)
      expect(await refused.json()).toMatchObject({ code: "redeem_failed", indeterminate: false })
      expect((await events()).map(e => e.kind)).toEqual(["reset_redeemed"])
      expect(tokenCalls).toBe(0)
    } finally {
      proxy.chatGpt!.release()
    }
  })

  it("plans an owned seat's banked resets, holds the seat on \"don't redeem\", and auto-redeems only once turned on", async () => {
    mkdirSync(storeDir, { recursive: true, mode: 0o700 })
    const token = `${part({ alg: "none" })}.${part({
      exp: Math.floor(NOW / 1000) + 3600,
      "https://api.openai.com/auth": { chatgpt_account_id: "workspace-6", chatgpt_account_user_id: "user-6__workspace-6", chatgpt_user_id: "user-6", chatgpt_plan_type: "pro" },
    })}.sig`
    writeFileSync(storePath, JSON.stringify({ version: 1, accounts: [{
      accountUserId: "user-6__workspace-6", accountId: "workspace-6", email: "out@example.test",
      refreshToken: "rt-6", accessToken: token, expiresAt: NOW + 3_600_000, tokenRotatedAt: NOW, exchangeStartedAt: null,
    }] }), { mode: 0o600 })
    const soon = Date.now() + 2 * 86_400_000
    const later = Date.now() + 3 * 86_400_000
    let credits = [
      { id: "c-soon", status: "available", expires_at: new Date(soon).toISOString() },
      { id: "c-later", status: "available", expires_at: new Date(later).toISOString() },
    ]
    let used = 100
    const consumed: string[] = []
    const serve = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === `${WHAM_PREFIX}rate-limit-reset-credits/consume`) {
        const body = JSON.parse(String(init?.body)) as { credit_id: string }
        consumed.push(body.credit_id)
        credits = credits.filter(c => c.id !== body.credit_id)
        used = 0
        return Response.json({ code: "ok", windows_reset: ["primary"] })
      }
      if (url === `${WHAM_PREFIX}rate-limit-reset-credits`) return Response.json({ available_count: credits.length, credits })
      if (url === `${WHAM_PREFIX}usage`) {
        return Response.json({
          user_id: "user-6", account_id: "workspace-6", plan_type: "pro",
          rate_limit: { limit_reached: used >= 100, primary_window: { used_percent: used, limit_window_seconds: 604_800, reset_at: Math.floor(Date.now() / 1000) + 4 * 86_400 } },
          rate_limit_reset_credits: { available_count: credits.length, applicable_available_count: used >= 100 ? credits.length : 0 },
        })
      }
      return serve(input, init)
    }) as typeof fetch
    saveSettings({ chatgpt: { resetAutoRedeem: false } })
    const proxy = await server("owned")
    await proxy.chatGpt!.acquire()
    try {
      type Plan = { settings: { enabled: boolean }; seats: Array<{ profile: string; listed: boolean; available: number; trigger: string; due: boolean; decision: string; next: { creditKey: string; expiresAt: number } | null }> }
      await proxy.app.fetch(new Request("http://localhost/v1/usage/quota/all"))
      const plan = async () => (await (await proxy.app.fetch(new Request("http://localhost/profiles/chatgpt-resets/plan"))).json()) as Plan
      const first = await plan()
      expect(first.settings.enabled).toBe(false)
      expect(first.seats).toHaveLength(1)
      expect(first.seats[0]).toMatchObject({ listed: true, available: 2, trigger: "usage", due: true, decision: "pending", next: { expiresAt: soon } })

      const decide = (body: unknown, origin?: string) => proxy.app.fetch(new Request("http://localhost/profiles/chatgpt-resets/decisions", {
        method: "PUT", headers: { "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify(body),
      }))
      const soonKey = first.seats[0]!.next!.creditKey
      expect((await decide({ creditKey: soonKey, decision: "prevent" }, "https://evil.example")).status).toBe(403)
      expect((await decide({ creditKey: soonKey, decision: "maybe" })).status).toBe(400)
      expect((await decide({ creditKey: "0123456789abcdef", decision: "prevent" })).status).toBe(404) // gitleaks:allow - an unknown credit key, not a credential
      expect((await decide({ creditKey: soonKey, decision: "prevent" })).status).toBe(200)
      // "Don't redeem" holds the seat, so the plan does not move on to its next reset.
      const prevented = (await plan()).seats[0] as unknown as { trigger: string; heldUntil: number | null; next: { expiresAt: number } }
      expect(prevented).toMatchObject({ trigger: "none", next: { expiresAt: later } })
      expect(prevented.heldUntil).toBeGreaterThan(Date.now())
      type Events = { events: Array<{ kind: string; profile: string; provider?: string; reset?: { trigger: string; outcome: string | null; creditKey: string } }> }
      const events = async () => ((await (await proxy.app.fetch(new Request("http://localhost/profiles/events"))).json()) as Events).events.filter(e => e.kind.startsWith("reset_"))
      saveSettings({ chatgpt: { resetAutoRedeem: true } })
      await proxy.chatGpt!.resetTick!()
      expect(consumed).toEqual([])
      expect(await events()).toEqual([])

      // Approving lifts the hold. Off: the tick plans and announces, and spends nothing.
      expect((await decide({ creditKey: soonKey, decision: "approve" })).status).toBe(200)
      saveSettings({ chatgpt: { resetAutoRedeem: false } })
      await proxy.chatGpt!.resetTick!()
      expect(consumed).toEqual([])
      expect((await events()).map(e => [e.kind, e.reset?.trigger])).toEqual([["reset_planned", "usage"]])

      saveSettings({ chatgpt: { resetAutoRedeem: true } })
      await proxy.chatGpt!.resetTick!()
      expect(consumed).toEqual(["c-soon"])
      const after = await events()
      expect(after.at(-1)).toMatchObject({ kind: "reset_redeemed", provider: "chatgpt", profile: first.seats[0]!.profile, reset: { trigger: "usage", outcome: "redeemed" } })
      expect(JSON.stringify(after)).not.toContain("c-soon")
      expect(tokenCalls).toBe(0)
    } finally {
      proxy.chatGpt!.release()
    }
  })

  it("refuses to redeem a reset where it follows another tool's store", async () => {
    writePool([account(0)])
    const proxy = await server("follow-external")
    const list = await (await proxy.app.fetch(new Request("http://localhost/profiles/list"))).json() as { profiles: Array<{ id: string }> }
    const res = await proxy.app.fetch(new Request(`http://localhost/profiles/${list.profiles[0]!.id}/chatgpt-resets/redeem`, { method: "POST" }))
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: "not_owned" })
    expect(whamCalls.filter(c => c.method === "POST")).toHaveLength(0)
  })

  it("refuses to sign a seat in where it follows another tool's store", async () => {
    writePool([account(0)])
    const proxy = await server("follow-external")
    const res = await post(proxy.app, "/profiles/chatgpt/connect/start", {})
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: "chatgpt_signin_unavailable" })
    expect(codeExchanges).toBe(0)
  })
})

describe("what a ChatGPT refusal says of its end", () => {
  const pin = { "x-meridian-profile": "seat0-pace-0" }
  const recoveryOf = async (response: Response) => (await response.json() as { error: { recovery: unknown } }).error.recovery
  const spent = (resetInS?: number) => () => new Response(JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }),
    { status: 429, headers: { "content-type": "application/json", ...(resetInS ? codexWindows([{ minutes: 10080, used: 100, resetInS }]) : {}) } })

  it("waits for a spent pool or pin, timed only by a reset the provider named", async () => {
    writePool([account(0), account(1)])
    respond = spent(3600)
    const { app } = await server("follow-external")
    expect(await recoveryOf(await app.fetch(responses(LUNA)))).toEqual({ kind: "wait", retry_at: expect.any(String), reason: "no_capacity" })
    expect(await recoveryOf(await app.fetch(responses(LUNA, pin)))).toEqual({ kind: "wait", retry_at: expect.any(String), reason: "account_spent" })
    respond = spent()
    writePool([account(0)])
    const untimed = (await server("follow-external")).app
    const response = await untimed.fetch(responses(LUNA))
    expect(response.headers.get("retry-after")).not.toBeNull()
    expect(await recoveryOf(response)).toEqual({ kind: "wait", retry_at: null, reason: "no_capacity" })
  })

  it("asks for a person when every login is refused, excluded by hand or missing", async () => {
    writePool([account(0), account(1)])
    respond = refused
    const { app } = await server("follow-external")
    expect(await recoveryOf(await app.fetch(responses(LUNA)))).toEqual({ kind: "person", retry_at: null, reason: "signed_out" })
    saveSettings({ routingExcludedProfiles: ["seat0-pace-0", "seat1-pace-1"] })
    expect(await recoveryOf(await (await server("follow-external")).app.fetch(responses(LUNA)))).toEqual({ kind: "person", retry_at: null, reason: expect.stringMatching(/^(account_excluded|signed_out)$/) })
    saveSettings({ routingExcludedProfiles: undefined })
    writePool([])
    expect(await recoveryOf(await (await server("follow-external")).app.fetch(responses(LUNA)))).toEqual({ kind: "person", retry_at: null, reason: "no_account" })
  })

  it("waits for the owner's renewal while the followed tokens have only expired", async () => {
    writePool([account(0, { expiresAt: NOW - 1 })])
    const { app } = await server("follow-external")
    expect(await recoveryOf(await app.fetch(responses(LUNA)))).toEqual({ kind: "wait", retry_at: null, reason: "no_capacity" })
    expect(await recoveryOf(await app.fetch(responses(LUNA, pin)))).toEqual({ kind: "wait", retry_at: null, reason: "account_unavailable" })
  })

  const failedEvent = (code: string) => ({ type: "response.failed", response: { id: "r1", status: "failed", error: { code, message: "try later" } } })
  const failedStream = (code: string, before = "") => () => new Response(`${before}event: response.failed\ndata: ${JSON.stringify(failedEvent(code))}\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } })

  it.each([
    ["server_error", {}, { kind: "retry", retry_at: null, reason: "upstream_error" }],
    ["rate_limit_exceeded", {}, { kind: "retry", retry_at: null, reason: "account_ruled_out" }],
    ["rate_limit_exceeded", pin, { kind: "wait", retry_at: null, reason: "account_spent" }],
    ["context_length_exceeded", {}, { kind: "request", retry_at: null, reason: "prompt_too_long" }],
  ] as const)("says it in a stream that fails after output: %s", async (code, headers, recovery) => {
    writePool([account(0)])
    const shown = `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "response.failed is only a word: é" })}\n\n`
    respond = failedStream(code, shown)
    const { app } = await server("follow-external")
    const text = await (await app.fetch(responses(LUNA, headers))).text()
    const failed = failedEvent(code)
    expect(text).toBe(`${shown}event: response.failed\ndata: ${JSON.stringify({ ...failed, response: { ...failed.response, error: { ...failed.response.error, recovery } } })}\n\n`)
    expect(upstreamCalls).toHaveLength(1)
  })

  it("says it in the failed stream a pinned seat answers with, and in JSON for a gateway's page", async () => {
    writePool([account(0)])
    respond = failedStream("server_error")
    const { app } = await server("follow-external")
    expect(await (await app.fetch(responses(LUNA, pin))).text()).toContain('"recovery":{"kind":"wait","retry_at":null,"reason":"account_spent"}')
    respond = () => new Response("<html>bad gateway</html>", { status: 502, headers: { "content-type": "text/html", "retry-after": "7" } })
    const page = await (await server("follow-external")).app.fetch(responses(LUNA))
    expect(page.status).toBe(502)
    expect(await page.json()).toEqual({ error: { type: "api_error", code: null, message: "<html>bad gateway</html>",
      recovery: { kind: "retry", retry_at: expect.any(String), reason: "upstream_error" } } })
  })

  it.each([true, false])("route availability turns positive for a pushed seat (pinned=%s)", async pinned => {
    resetCodexUsageCache()
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
    const accessToken = `${part({ alg: "RS256" })}.${part({ exp: Math.floor(NOW / 1000) + 3600, "https://api.openai.com/auth": {
      chatgpt_account_id: "workspace-0", chatgpt_account_user_id: "user-0__workspace-0", chatgpt_user_id: "user-0", chatgpt_plan_type: "pro" } })}.sig`
    catalog = () => Response.json({ models: [{ slug: LUNA.model, visibility: "list", available_in_plans: ["pro"], supported_reasoning_levels: [{ effort: "low" }] }] })
    wham = url => url.endsWith("/wham/usage") ? Response.json({ user_id: "user-0", account_id: "workspace-0", plan_type: "pro",
      rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 604_800, reset_at: Math.floor(NOW / 1000) + 3600 } } }) : undefined
    writePool([])
    const { app } = await server("follow-external")
    const available = async (headers: Record<string, string> = {}) => (await (await app.fetch(new Request(
      `http://localhost/profiles/route-availability?provider=chatgpt&model=${LUNA.model}&variant=low`, { headers }))).json() as { available: boolean }).available
    expect(await available()).toBe(false)
    const pushed = await app.fetch(new Request("http://127.0.0.1/profiles/injected-tokens", {
      method: "POST", headers: { host: "127.0.0.1:3456", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() },
      body: JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), source: "master", claude: [], chatgpt: [
        { name: "seat0-pace-0", accountUserId: "user-0__workspace-0", accountId: "workspace-0", email: "seat0@example.test", accessToken, expiresAt: NOW + 3_600_000 }] }),
    }), LOOPBACK_PEER)
    expect(await pushed.json()).toMatchObject({ accepted: { chatgpt: ["seat0-pace-0"] } })
    const headers: Record<string, string> = pinned ? { "x-meridian-profile": "user-0__workspace-0" } : {}
    const answered = (async () => { while (!await available(headers)) await new Promise(resolve => setImmediate(resolve)) })()
    await Promise.race([answered, new Promise((_, reject) => AbortSignal.timeout(8_000).addEventListener("abort", () => reject(new Error("never available"))))])
    expect(whamCalls.filter(call => call.url.endsWith("/wham/usage"))).toHaveLength(1)
    expect(upstreamCalls).toEqual([])
  }, 10_000)
})

/** The access another machine pushes for a seat; `issue` tells a later one of the same seat apart. */
const pushedAccess = (seat: number, issue = 0) => {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "RS256" })}.${part({ exp: Math.floor(NOW / 1000) + 8 * 3600, iat: issue, "https://api.openai.com/auth": {
    chatgpt_account_id: `workspace-${seat}`, chatgpt_account_user_id: `user-${seat}__workspace-${seat}`, chatgpt_user_id: `user-${seat}`, chatgpt_plan_type: "pro" } })}.sig`
}
const pushedSeat = (seat: number, issue = 0) => ({ name: `seat-${seat}`, accountUserId: `user-${seat}__workspace-${seat}`, accountId: `workspace-${seat}`,
  email: null, accessToken: pushedAccess(seat, issue), expiresAt: NOW + 8 * 3_600_000 })
const pushSeats = async (app: Awaited<ReturnType<typeof server>>["app"], seats: readonly ReturnType<typeof pushedSeat>[]) => {
  const pushed = await app.fetch(new Request("http://127.0.0.1/profiles/injected-tokens", {
    method: "POST", headers: { host: "127.0.0.1:3456", "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() },
    body: JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), source: "master", claude: [], chatgpt: seats }),
  }), LOOPBACK_PEER)
  expect(await pushed.json()).toMatchObject({ accepted: { chatgpt: seats.map(seat => seat.name) } })
}

describe("route availability on pushed ChatGPT seats alone", () => {
  const clock = Date.now
  let ahead = 0
  let used: Record<number, number> = {}
  let usageOf: (seat: number) => Response | undefined = () => undefined
  const model = "gpt-6.2-sol"
  type Answer = { available: boolean; routable_allotment: number; observed_at: number | null; reason?: string }
  type App = Awaited<ReturnType<typeof server>>["app"]
  const at = (ms: number) => { ahead = ms }
  const usageReads = () => whamCalls.filter(call => call.url.endsWith("/wham/usage")).map(call => [0, 1, 2].find(seat => call.authorization === `Bearer ${pushedAccess(seat)}`))
  const ask = async (app: App, headers: Record<string, string> = {}, wanted = model, tier?: string) => (await (await app.fetch(new Request(
    `http://localhost/profiles/route-availability?provider=chatgpt&model=${wanted}&variant=low${tier ? `&loaner_tier=${tier}` : ""}`, { headers }))).json()) as Answer
  /** Asks until the background reads the first question started have ended in `wanted`. */
  const until = async (app: App, wanted: (answer: Answer) => boolean, tier?: string) => {
    const deadline = AbortSignal.timeout(8_000)
    for (;;) {
      const answer = await ask(app, {}, model, tier)
      if (wanted(answer)) return answer
      if (deadline.aborted) throw new Error(`still ${JSON.stringify(answer)}`)
      await new Promise(resolve => setImmediate(resolve))
    }
  }
  const pushedServer = async (seats: number) => {
    process.env.MERIDIAN_CHATGPT_STORE_PATH = join(dir, "no-login-of-its-own.json")
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    const { app } = await server("owned")
    await pushSeats(app, Array.from({ length: seats }, (_, seat) => pushedSeat(seat)))
    return app
  }
  const turn = async (app: App) => { await (await app.fetch(responses({ ...LUNA, model }))).text() }

  beforeEach(() => {
    resetCodexUsageCache()
    ahead = 0
    used = {}
    usageOf = () => undefined
    Date.now = () => clock() + ahead
    catalog = () => Response.json({ models: [{ slug: model, visibility: "list", available_in_plans: ["pro"], supported_reasoning_levels: [{ effort: "low" }] }] })
    wham = (url, authorization) => {
      const seat = [0, 1, 2].find(candidate => authorization === `Bearer ${pushedAccess(candidate)}`)
      return url.endsWith("/wham/usage") && seat !== undefined ? usageOf(seat) ?? Response.json({ user_id: `user-${seat}`, account_id: `workspace-${seat}`, plan_type: "pro",
        rate_limit: { primary_window: { used_percent: used[seat] ?? 20, limit_window_seconds: 604_800, reset_at: Math.floor(NOW / 1000) + 86_400 } } }) : undefined
    }
  })
  afterEach(() => {
    Date.now = clock
    delete process.env.MERIDIAN_CREDENTIALS_READONLY
  })

  it("is read again once its reading has lapsed, at most every two minutes", async () => {
    const app = await pushedServer(1)
    expect(await ask(app)).toMatchObject({ available: false })
    await until(app, answer => answer.available)
    at(60_000)
    expect(await ask(app)).toMatchObject({ available: false, observed_at: null })
    expect(usageReads()).toEqual([0])
    at(125_000)
    await until(app, answer => answer.available)
    expect(usageReads()).toEqual([0, 0])
    expect(upstreamCalls).toEqual([])
  }, 10_000)

  it("asks one seat after another, so a quiet instance keeps an answer", async () => {
    const app = await pushedServer(3)
    used = { 0: 100 }
    await until(app, answer => answer.available)
    expect(usageReads()).toEqual([0, 1])
    // A yes that is about to lapse has the next seat read while it still stands.
    at(20_000)
    expect(await ask(app)).toMatchObject({ available: true })
    await until(app, answer => answer.observed_at! > clock() + 10_000)
    expect(usageReads()).toEqual([0, 1, 2])
    at(45_000)
    expect(await ask(app)).toMatchObject({ available: true })
  }, 10_000)

  it.each(["prioritized", "unrestricted"])("a question about the %s tier has a seat of that tier read, and no other", async tier => {
    const app = await pushedServer(2)
    const saved = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ routingLoanerTiers: { version: 1, pools: { openai: {
        observedAt: NOW, validUntil: NOW + 120_000, profiles: ["seat-0", "seat-1"], prioritized: ["seat-1"], unrestricted: ["seat-1"] } } } }),
    }))
    expect(saved.status).toBe(200)
    expect(await ask(app, {}, model, tier)).toMatchObject({ available: false, reason: "usage_unread" })
    await until(app, answer => answer.available, tier)
    expect(usageReads()).toEqual([1])
    expect(upstreamCalls).toEqual([])
  }, 10_000)

  it("counts a seat that has just answered on a reading up to five minutes old, until it refuses", async () => {
    const app = await pushedServer(1)
    await until(app, answer => answer.available)
    usageOf = () => new Response("{}", { status: 503 })
    respond = () => completed("pong", codexWindows([{ minutes: 10080, used: 60, resetInS: 86_400 }]))
    at(4 * 60_000)
    expect(await ask(app)).toMatchObject({ available: false })
    await turn(app)
    expect(await ask(app)).toMatchObject({ available: true, routable_allotment: 0.4, observed_at: expect.any(Number) })
    at(4 * 60_000 + 31_000)
    expect(await ask(app)).toMatchObject({ available: false })
    respond = () => new Response(JSON.stringify({ error: { type: "usage_limit_reached", message: "spent" } }), { status: 429, headers: { "content-type": "application/json" } })
    await turn(app)
    expect(await ask(app)).toMatchObject({ available: false })
  }, 10_000)

  it("says why not until its reading is in and once it has lapsed, and nothing beside a yes", async () => {
    const app = await pushedServer(1)
    const no = { version: 1, provider: "chatgpt", model, variant: "low", available: false, routable_allotment: 0, observed_at: null }
    expect(await ask(app)).toEqual({ ...no, reason: "usage_unread" })
    expect(await until(app, answer => answer.available)).not.toHaveProperty("reason")
    at(60_000)
    expect(await ask(app)).toEqual({ ...no, reason: "usage_stale" })
  }, 10_000)

  it.each([
    ["no_room", { spent: true }],
    ["usage_read_failed", { usage: 401 }],
    ["usage_unconfirmed", { stranger: true }],
    ["model_not_offered", { asked: "gpt-5" }],
    ["models_unread", { catalog: 503 }],
    ["account_excluded", { excluded: true }],
    ["unsupported_request", { headers: { "x-meridian-require": "cvp" } }],
    ["no_account", { headers: { "x-meridian-profile": "nobody" } }],
  ] as const)("says why not: %s", async (reason, given) => {
    if ("spent" in given) used = { 0: 100 }
    if ("usage" in given) usageOf = () => new Response("{}", { status: given.usage })
    if ("stranger" in given) usageOf = () => Response.json({ plan_type: "pro", rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 604_800, reset_at: Math.floor(NOW / 1000) + 86_400 } } })
    if ("catalog" in given) catalog = () => new Response("{}", { status: given.catalog })
    if ("excluded" in given) saveSettings({ routingExcludedProfiles: ["seat-0"] })
    const app = await pushedServer(1)
    const headers = "headers" in given ? given.headers : {}
    const answer = async () => ask(app, headers, "asked" in given ? given.asked : model)
    const deadline = AbortSignal.timeout(8_000)
    let last = await answer()
    while (last.reason !== reason && !deadline.aborted) { await new Promise(resolve => setImmediate(resolve)); last = await answer() }
    expect(last).toMatchObject({ available: false, routable_allotment: 0, observed_at: null, reason })
    expect(JSON.stringify(last)).not.toContain("seat-0")
  }, 10_000)
})

describe("a strict usage reserve on a pushed seat nobody has read yet", () => {
  const clock = Date.now
  const WEEK_S = 7 * 86_400
  const [strict, other] = ["seat-0", "seat-1"] as const
  type App = Awaited<ReturnType<typeof server>>["app"]
  let ahead = 0
  /** What the usage endpoint says of the strict seat: percent used and when its week ends. */
  let week: { readonly used: number; readonly endsInS: number } | "unreadable" = { used: 1, endsInS: 3 * 86_400 }
  const usageReads = () => whamCalls.filter(call => call.url.endsWith("/wham/usage") && call.authorization === `Bearer ${pushedAccess(0)}`).length
  const sentTo = () => upstreamCalls.map(call => call.accountId)
  const post = (app: App, path: string, body: unknown, headers: Record<string, string> = {}) => app.fetch(new Request(`http://localhost${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }))
  const put = async (app: App, body: unknown) => {
    expect((await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }))).status).toBe(200)
  }
  const start = async (settings: Record<string, unknown> = {}) => {
    process.env.MERIDIAN_CHATGPT_STORE_PATH = join(dir, "no-login-of-its-own.json")
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    const { app } = await server("owned")
    await pushSeats(app, [pushedSeat(0), pushedSeat(1)])
    await put(app, { usageReserves: { [strict]: { seven_day: { floor: 25, ceiling: 25 }, strict: true } }, profileOrder: [strict, other], ...settings })
    return app
  }
  const tiers = () => {
    const observedAt = Date.now()
    return { version: 1, pools: { openai: { observedAt, validUntil: observedAt + 120_000, profiles: [strict, other], prioritized: [strict], unrestricted: [strict] } } }
  }
  const tier = (app: App, name: string) => post(app, "/loaner-tiers/v1/v1/responses", { ...LUNA, stream: false }, { "x-meridian-loaner-tier": name })
  const work = (app: App, headers: Record<string, string> = {}) => post(app, "/v1/responses", { ...LUNA, stream: false }, headers)
  const ROUTES: Record<string, { readonly refused: number; readonly go: (app: App) => Promise<Response> }> = {
    warm: { refused: 429, go: async app => post(app, `/profiles/${strict}/warm`, {}) },
    pin: { refused: 429, go: async app => work(app, { "x-meridian-profile": strict }) },
    unrestricted: { refused: 503, go: async app => { await put(app, { routingLoanerTiers: tiers() }); return tier(app, "unrestricted") } },
    prioritized: { refused: 503, go: async app => { await put(app, { routingLoanerTiers: tiers() }); return tier(app, "prioritized") } },
    "ordinary work": { refused: 200, go: async app => work(app) },
    "a stand-in for the active seat": { refused: 429, go: async app => {
      saveSettings({ chatGptActiveSeat: "user-1__workspace-1" })
      const answer = respond
      respond = call => call.accountId === "workspace-1" ? rateLimited(codexWindows([{ minutes: 10080, used: 100, resetInS: 86_400 }])) : answer(call, 0)
      return work(app)
    } },
    "a session placed by room": { refused: 200, go: async app => {
      await put(app, { routing: "active+priority" })
      return work(app, { "x-meridian-session": "a" })
    } },
  }

  beforeEach(() => {
    resetCodexUsageCache()
    ahead = 0
    Date.now = () => clock() + ahead
    catalog = () => Response.json({ models: [{ slug: LUNA.model, visibility: "list", available_in_plans: ["pro"], supported_reasoning_levels: [{ effort: "low" }] }] })
    wham = (url, authorization) => {
      const n = [0, 1].find(seat => authorization === `Bearer ${pushedAccess(seat)}`)
      if (!url.endsWith("/wham/usage") || n === undefined) return undefined
      const said = n === 0 ? week : { used: 60, endsInS: 3 * 86_400 }
      return said === "unreadable" ? undefined : Response.json({ user_id: `user-${n}`, account_id: `workspace-${n}`, plan_type: "pro",
        rate_limit: { primary_window: { used_percent: said.used, limit_window_seconds: WEEK_S, reset_at: Math.floor(Date.now() / 1000) + said.endsInS } } })
    }
  })
  afterEach(() => {
    Date.now = clock
    delete process.env.MERIDIAN_CREDENTIALS_READONLY
    saveSettings({ routing: undefined, routingManagedExcludedProfiles: undefined })
  })

  for (const [route, { refused: status, go }] of Object.entries(ROUTES)) {
    it(`has it read first and keeps ${route} off a seat at its limit`, async () => {
      week = { used: 25, endsInS: 3 * 86_400 }
      const app = await start()
      const response = await go(app)
      await response.text()
      expect(response.status).toBe(status)
      expect(sentTo()).not.toContain("workspace-0")
      expect(usageReads()).toBe(1)
    })

    it.each([["below its limit", 10, 3 * 86_400], ["whose week has not started", 0, WEEK_S]])(`lets ${route} use a seat %s`, async (_name, used, endsInS) => {
      week = { used, endsInS }
      const app = await start()
      const response = await go(app)
      await response.text()
      expect(response.status).toBe(200)
      expect(sentTo().at(-1)).toBe("workspace-0")
    })

    it(`keeps ${route} off a seat whose usage cannot be read`, async () => {
      week = "unreadable"
      const app = await start()
      const response = await go(app)
      await response.text()
      expect(response.status).toBe(status)
      expect(sentTo()).not.toContain("workspace-0")
    })
  }

  it("says that the usage could not be read and invites the same request again", async () => {
    week = "unreadable"
    const app = await start()
    for (const response of [await ROUTES.pin!.go(app), await ROUTES.warm!.go(app)]) {
      expect(response.status).toBe(429)
      expect(response.headers.get("retry-after")).toBe("60")
      const { error } = await response.json() as { error: { message: string; recovery: unknown } }
      expect(error.message).toContain("could not be read")
      expect(error.recovery).toEqual({ kind: "retry", retry_at: null, reason: "usage_unread" })
    }
    await put(app, { routingManagedExcludedProfiles: [other] })
    const pool = await work(app, { "x-meridian-route-refusal": "1", "x-request-id": crypto.randomUUID() })
    expect(pool.status).toBe(429)
    const { error } = await pool.json() as { error: Record<string, unknown> }
    expect(error).toMatchObject({ code: "no_routable_account", message: expect.stringContaining("could not be read"), recovery: { kind: "retry", retry_at: null, reason: "usage_unread" } })
    // Nothing proves the pool out of capacity, so no client may leave it for another provider.
    expect(error.route_refusal).toBeUndefined()
    expect(upstreamCalls).toEqual([])
    // One failed read is not repeated for every request.
    expect(usageReads()).toBe(1)
  })

  it("waits for a reading only so long", async () => {
    const answer = Promise.withResolvers<Response>()
    const fetched = globalThis.fetch
    globalThis.fetch = (((input: string | URL | Request, init?: RequestInit) => String(input).endsWith("/wham/usage") ? answer.promise : fetched(input, init)) as typeof fetch)
    const app = await start()
    const startedAt = performance.now()
    expect((await ROUTES.pin!.go(app)).status).toBe(429)
    expect(performance.now() - startedAt).toBeLessThan(REFUSAL_READ_WAIT_MS + 2_000)
    expect(upstreamCalls).toEqual([])
    // The reads of all servers in this process share their slots.
    answer.resolve(new Response("{}", { status: 503 }))
  }, 10_000)

  it("does not take an old reading for room, and has it read again", async () => {
    week = { used: 1, endsInS: 3 * 86_400 }
    const app = await start()
    await (await ROUTES.warm!.go(app)).text()
    expect(sentTo()).toEqual(["workspace-0"])
    week = { used: 30, endsInS: 3 * 86_400 }
    ahead = 7 * 60_000
    expect((await ROUTES.warm!.go(app)).status).toBe(429)
    expect(sentTo()).toEqual(["workspace-0"])
    expect(usageReads()).toBe(2)
    // OpenAI may give everybody a new week early: the next reading opens the seat again.
    week = { used: 0, endsInS: WEEK_S }
    ahead = 14 * 60_000
    expect((await ROUTES.warm!.go(app)).status).toBe(200)
  })

  it("is passed by a person's force alone, unread as it is", async () => {
    week = "unreadable"
    const app = await start({ allowForcingForbiddenProfile: true })
    saveSettings({ allowForcingForbiddenProfile: true })
    const activate = (force: boolean) => post(app, "/profiles/active", { profile: strict, ...(force ? { force } : {}) }, { origin: "http://localhost" })
    expect(await (await activate(false)).json()).toMatchObject({ code: "usage_reserve", error: expect.stringContaining("could not be read") })
    expect((await activate(true)).status).toBe(200)
    await put(app, { routingLoanerTiers: tiers() })
    expect((await tier(app, "unrestricted")).status).toBe(200)
    expect(sentTo()).toEqual(["workspace-0"])
  })

  it("counts as open until somebody has read it, and closes with a reading at its limit", async () => {
    week = { used: 25, endsInS: 3 * 86_400 }
    const app = await start({ routing: "active+priority" })
    const open = async () => (await (await app.fetch(new Request("http://localhost/profiles/sessions"))).json() as { chatgpt: { accounts: { account: string; open: boolean }[] } })
      .chatgpt.accounts.find(({ account }) => account === strict)?.open
    expect(await open()).toBe(true)
    expect((await ROUTES.pin!.go(app)).status).toBe(429)
    expect(await open()).toBe(false)
  })

  it("is activated once its reading shows room", async () => {
    week = { used: 1, endsInS: 3 * 86_400 }
    const app = await start()
    expect((await post(app, "/profiles/active", { profile: strict })).status).toBe(200)
  })

  it("turns route availability for its tier positive once a question has had it read", async () => {
    week = { used: 1, endsInS: 3 * 86_400 }
    const app = await start()
    await put(app, { routingLoanerTiers: tiers() })
    const deadline = AbortSignal.timeout(8_000)
    for (;;) {
      const answer = await (await app.fetch(new Request(`http://localhost/profiles/route-availability?provider=chatgpt&model=${LUNA.model}&variant=low&loaner_tier=unrestricted`))).json() as { available: boolean }
      if (answer.available) break
      if (deadline.aborted) throw new Error(`still ${JSON.stringify(answer)}`)
      await new Promise(resolve => setImmediate(resolve))
    }
    expect(upstreamCalls).toEqual([])
  }, 10_000)

  it("leaves a reserve that is not strict as it was: nobody waits for a reading", async () => {
    week = { used: 90, endsInS: 3 * 86_400 }
    const app = await start()
    await put(app, { usageReserves: { [strict]: { seven_day: { floor: 25, ceiling: 25 } } } })
    await (await ROUTES.pin!.go(app)).text()
    expect(sentTo()).toEqual(["workspace-0"])
    expect(usageReads()).toBe(0)
  })
})

describe("a refused GPT turn on pushed seats", () => {
  type PushedSeat = {
    /** Percent of the week used, as its last answer and its reading say. */
    readonly used: number
    /** What its reading says, where that differs from its last answer. */
    readonly reads?: number
    readonly weekInS?: number
    /** Its last turn was refused with a 429 that named no window. */
    readonly limited?: true
    readonly managed?: string
    readonly reserve?: number
    /** Its usage cannot be read. */
    readonly unreadable?: true
    /** The instance's own login serves it, not a push. */
    readonly own?: true
  }
  const model = "gpt-6.2-sol"
  const clock = Date.now
  const spent = { used: 100, weekInS: 7200 } as const
  const resetAt = (inS: number) => Math.floor(NOW / 1000) + inS
  type App = Awaited<ReturnType<typeof server>>["app"]
  let ahead = 0
  let seats: readonly PushedSeat[] = []
  let onUsageRead: (seat: number) => void = () => undefined
  const usageReads = () => whamCalls.filter(call => call.url.endsWith("/wham/usage")).map(call => seatOf(call.authorization))
  const seatOf = (authorization: string | null) => {
    const claims = JSON.parse(Buffer.from(authorization?.split(".")[1] ?? "e30", "base64url").toString()) as Record<string, { chatgpt_user_id?: string } | undefined>
    return Number(claims["https://api.openai.com/auth"]?.chatgpt_user_id?.slice("user-".length) ?? -1)
  }
  /** The background reads of a refusal run on answers the mock gives at once. */
  const settled = async () => { for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve)) }
  const turn = async (app: App, given: { headers?: Record<string, string>; effort?: string; signal?: AbortSignal } = {}) => {
    const requestId = crypto.randomUUID()
    const asked = responses({ ...LUNA, model, reasoning: { effort: given.effort ?? "low" } }, { "x-meridian-route-refusal": "1", "x-request-id": requestId, ...given.headers })
    const response = await app.fetch(given.signal ? new Request(asked, { signal: given.signal }) : asked)
    const text = await response.text()
    // A client that has left is answered with nothing at all.
    const error = (text && response.headers.get("content-type")?.includes("json") ? (JSON.parse(text) as { error?: Record<string, unknown> }).error : undefined) ?? {}
    expect(response.headers.get("x-meridian-route-refusal")).toBe(error.route_refusal ? "1" : null)
    return { status: response.status, reason: (error.route_refusal as { reason?: string } | undefined)?.reason ?? null, resetAt: error.reset_at ?? null }
  }
  const limited = () => new Response(JSON.stringify({ detail: "usage limit" }), { status: 429, headers: { "content-type": "application/json" } })
  const until = async (done: () => boolean) => {
    const deadline = AbortSignal.timeout(8_000)
    while (!done()) { if (deadline.aborted) throw new Error("never"); await new Promise(resolve => setImmediate(resolve)) }
  }
  let letGo = () => {}
  /** Holds every usage answer back until it is let go. */
  const heldReads = () => {
    const open = new Set<() => void>()
    letGo = () => { for (const answer of [...open]) answer() }
    const held = { open, letGo }
    const answered = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/wham/usage")) {
        const { promise, resolve } = Promise.withResolvers<void>()
        const answer = () => { open.delete(answer); resolve() }
        open.add(answer)
        // Asked now, answered later: the mock's record keeps the order of the questions.
        const response = answered(input, init)
        await promise
        return response
      }
      return answered(input, init)
    }) as typeof fetch
    return held
  }
  /** The waits of refused turns, seen by the timer that bounds each. */
  const waits = () => {
    const begun: { end: () => void; ended: boolean; listening: boolean }[] = []
    const [set, clear] = [globalThis.setTimeout, globalThis.clearTimeout]
    const timers = new Map<unknown, (typeof begun)[number]>()
    const spies = [
      spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) => {
        const timer = set(handler, ms, ...rest)
        if (ms === REFUSAL_READ_WAIT_MS) {
          const wait = { end: handler, ended: false, listening: false }
          begun.push(wait)
          timers.set(timer, wait)
        }
        return timer
      }) as typeof setTimeout),
      spyOn(globalThis, "clearTimeout").mockImplementation(((timer: Parameters<typeof clearTimeout>[0]) => {
        const wait = timers.get(timer)
        if (wait) wait.ended = true
        clear(timer)
      }) as typeof clearTimeout),
      ...(["addEventListener", "removeEventListener"] as const).map(name => {
        const real = AbortSignal.prototype[name]
        return spyOn(AbortSignal.prototype, name).mockImplementation(function (this: AbortSignal, ...args: Parameters<typeof real>) {
          const wait = begun.find(candidate => candidate.end === args[1])
          if (wait) wait.listening = name === "addEventListener"
          real.apply(this, args)
        } as typeof real)
      }),
    ]
    return { begun, restore: () => { for (const spy of spies) spy.mockRestore() } }
  }
  const proven = (reason: string, inS: number) => ({ status: 429, reason, resetAt: new Date(resetAt(inS) * 1000).toISOString() })

  /** An instance whose seats have each answered, or refused, one turn, so that none takes another. */
  const instance = async (given: readonly PushedSeat[], mode = "follow-external") => {
    seats = given
    writePool(given.flatMap((seat, n) => seat.own ? [account(n, { accessToken: pushedAccess(n), planType: "pro", expiresAt: NOW + 8 * 3_600_000 })] : []))
    const { app } = await server(mode)
    await pushSeats(app, given.flatMap((seat, n) => seat.own ? [] : [pushedSeat(n)]))
    await (await app.fetch(new Request("http://localhost/v1/models"))).text()
    const names = (await (await app.fetch(new Request("http://localhost/profiles/list"))).json() as { profiles: { id: string; seat?: string }[] }).profiles
    const id = (n: number) => names.find(profile => profile.seat === `user-${n}__workspace-${n}`)!.id
    respond = call => {
      const seat = given[Number(call.accountId!.slice("workspace-".length))]!
      return seat.limited ? limited()
        : completed("pong", codexWindows([{ minutes: 10080, used: seat.used, resetInS: seat.weekInS ?? 7200 }]))
    }
    for (const n of given.keys()) await (await app.fetch(responses({ ...LUNA, model }, { "x-meridian-profile": id(n) }))).text()
    ahead += 1_000
    const saved = await app.fetch(new Request("http://localhost/settings/api/routing", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
      routingManagedExcludedProfiles: given.flatMap((seat, n) => seat.managed ? [id(n)] : []),
      usageReserves: Object.fromEntries(given.flatMap((seat, n) => seat.reserve ? [[id(n), { seven_day: { floor: seat.reserve, ceiling: seat.reserve } }]] : [])),
      routingManagedChatGptExclusionEvidence: { version: 1, observedAt: Date.now() - 100, reasons: Object.fromEntries(given.flatMap((seat, n) => seat.managed ? [[id(n), seat.managed]] : [])) },
    }) }))
    expect(saved.status).toBe(200)
    if (given.some(seat => seat.own)) {
      ahead += 31_000
      await (await app.fetch(new Request("http://localhost/v1/usage/quota/all"))).text()
    }
    upstreamCalls = []
    whamCalls = []
    return Object.assign(app, { seatId: id })
  }

  beforeEach(() => {
    resetCodexUsageCache()
    ahead = 0
    onUsageRead = () => undefined
    Date.now = () => clock() + ahead
    catalog = () => Response.json({ models: [{ slug: model, visibility: "list", available_in_plans: ["pro"], supported_reasoning_levels: [{ effort: "low" }] }] })
    wham = (url, authorization) => {
      const n = seatOf(authorization), seat = seats[n]
      if (!url.endsWith("/wham/usage") || !seat) return undefined
      onUsageRead(n)
      if (seat.unreadable) return undefined
      return Response.json({ user_id: `user-${n}`, account_id: `workspace-${n}`, plan_type: "pro",
        credits: { has_credits: false, unlimited: false, overage_limit_reached: false, balance: "0" },
        rate_limit: { primary_window: { used_percent: seat.reads ?? seat.used, limit_window_seconds: 604_800, reset_at: resetAt(seat.weekInS ?? 7200) } } })
    }
  })
  afterEach(async () => {
    // A read left open would keep its slot in the usage service.
    globalThis.fetch = mockFetch as typeof fetch
    letGo()
    letGo = () => {}
    await settled()
    Date.now = clock
  })

  it.each<[string, readonly PushedSeat[], ReturnType<typeof proven> | null]>([
    ["all spent", [spent, { used: 100, weekInS: 3600 }], proven("quota_exhausted", 3600)],
    ["one at its own usage reserve, one spent", [{ used: 96, weekInS: 10_800, reserve: 95 }, spent], proven("reserve_held", 7200)],
    ["one kept out as spent, one spent", [{ used: 20, managed: "spent" }, spent], proven("quota_exhausted", 7200)],
    ["one kept out for its reserve, one spent", [{ used: 20, managed: "weekly-reserve" }, spent], proven("reserve_held", 7200)],
    ["one known spent from a 429 alone", [{ ...spent, limited: true }], proven("quota_exhausted", 7200)],
    ["one of its own spent, one pushed spent", [{ ...spent, own: true }, { used: 100, weekInS: 3600 }], proven("quota_exhausted", 3600)],
    ["one spent, one that cannot be read", [spent, { ...spent, unreadable: true }], null],
    ["one spent, one refused by a 429 though its plan has room", [spent, { used: 40, limited: true }], null],
    ["one spent by its last answer, with room by its reading", [spent, { used: 100, reads: 40 }], null],
  ])("is proven by a reading of every seat it could reach, which it waits for: %s", async (_name, given, expected) => {
    const app = await instance(given)
    const answer = await turn(app)
    if (expected) expect(answer).toEqual(expected)
    else expect(answer.reason).toBeNull()
    expect(usageReads().toSorted()).toEqual(given.flatMap((seat, n) => seat.managed || seat.own ? [] : [n]))
    expect(upstreamCalls).toEqual([])
  })

  it("is proven on the second try after the last seat's 429, with 11 seats read in 300 ms each", async () => {
    const last = 10
    const app = await instance([...Array.from({ length: last }, () => spent), { ...spent, used: 20, reads: 100 }])
    const answered = globalThis.fetch
    let open = 0, most = 0
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).startsWith(WHAM_PREFIX)) return answered(input, init)
      most = Math.max(most, ++open)
      try {
        const response = answered(input, init)
        await new Promise(resolve => setTimeout(resolve, 300))
        return await response
      } finally { open-- }
    }) as typeof fetch
    respond = limited
    const refused = await turn(app)
    // The refusal the provider gave is answered as ever, before any reading is in.
    expect(refused).toMatchObject({ status: 429, reason: null })
    expect(open).toBe(4)
    expect(await turn(app)).toEqual(proven("quota_exhausted", 7200))
    expect(usageReads().toSorted((a, b) => a - b)).toEqual(Array.from({ length: last + 1 }, (_, n) => n))
    expect(whamCalls).toHaveLength(last + 1)
    expect(most).toBe(4)
    expect(upstreamCalls.map(call => call.accountId)).toEqual([`workspace-${last}`])
  }, 10_000)

  it("counts a reading begun in the very millisecond of the 429", async () => {
    const app = await instance([{ ...spent, used: 20, reads: 100 }])
    const frozen = Date.now()
    Date.now = () => frozen
    respond = limited
    expect((await turn(app)).reason).toBeNull()
    expect((await turn(app)).reason).toBe("quota_exhausted")
    expect(usageReads()).toEqual([0])
  })

  it("shares the readings of turns refused at the same time", async () => {
    const app = await instance([spent, spent, { ...spent, limited: true }])
    const held = heldReads()
    const both = [turn(app), turn(app)]
    await until(() => held.open.size === 3)
    await settled()
    expect(usageReads().toSorted()).toEqual([0, 1, 2])
    held.letGo()
    expect((await Promise.all(both)).map(({ reason }) => reason)).toEqual(["quota_exhausted", "quota_exhausted"])
    expect(usageReads().toSorted()).toEqual([0, 1, 2])
  })

  it.each(["the client leaves", "no reading comes in time"] as const)("ends its wait without a proof when %s, and leaves nothing behind", async how => {
    const app = await instance([spent])
    const held = heldReads(), seen = waits(), client = new AbortController()
    try {
      const refused = turn(app, { signal: client.signal })
      await until(() => seen.begun.length === 1)
      expect(seen.begun[0]).toMatchObject({ ended: false, listening: true })
      if (how === "the client leaves") client.abort()
      else seen.begun[0]!.end()
      expect((await refused).reason).toBeNull()
      expect(seen.begun).toHaveLength(1)
      expect(seen.begun[0]).toMatchObject({ ended: true, listening: false })
      expect(held.open.size).toBe(1)
      // The reading goes on, for the next turn.
      held.letGo()
      await settled()
      expect((await turn(app)).reason).toBe("quota_exhausted")
      expect(usageReads()).toEqual([0])
    } finally {
      seen.restore()
    }
  })

  it.each<[string, readonly PushedSeat[], (app: Awaited<ReturnType<typeof instance>>) => Parameters<typeof turn>[1] | void]>([
    ["is pinned", [spent, spent], app => ({ headers: { "x-meridian-profile": app.seatId(0) } })],
    ["meets a manual hold", [spent, spent], app => { saveSettings({ routingHeldProfiles: [app.seatId(0)] }) }],
    ["asks for what no plan offers", [spent, spent], () => ({ effort: "unknown" })],
    ["meets a seat kept out without a stated reason", [spent, spent], app => { saveSettings({ routingManagedExcludedProfiles: [app.seatId(0)] }) }],
    ["could reach a seat of the instance's own with room by its reading", [{ used: 100, reads: 40, own: true }, spent], () => undefined],
  ])("does not wait when it %s", async (_name, given, change) => {
    const app = await instance(given)
    heldReads()
    const seen = waits()
    try {
      const asked = change(app) ?? {}
      expect((await turn(app, asked)).reason).toBeNull()
      expect(seen.begun).toEqual([])
    } finally {
      seen.restore()
    }
  })

  it("does not wait for a seat whose access lapsed", async () => {
    const app = await instance([spent, { used: 20 }])
    respond = () => refused()
    await turn(app)
    heldReads()
    const seen = waits()
    try {
      expect((await turn(app)).reason).toBeNull()
      expect(seen.begun).toEqual([])
    } finally {
      seen.restore()
    }
  })

  it("is judged anew after the wait: a seat kept out meanwhile without a reason, or access replaced meanwhile, leaves it unproven", async () => {
    for (const change of ["excluded", "replaced"] as const) {
      resetCodexUsageCache()
      saveSettings({ routingManagedExcludedProfiles: undefined })
      const app = await instance([spent, spent])
      const held = heldReads()
      const refused = turn(app)
      await until(() => held.open.size === 2)
      if (change === "excluded") saveSettings({ routingManagedExcludedProfiles: [app.seatId(0)] })
      else await pushSeats(app, [pushedSeat(0, 1), pushedSeat(1)])
      held.letGo()
      expect((await refused).reason).toBeNull()
      globalThis.fetch = mockFetch as typeof fetch
    }
  })

  describe("whose access was read shortly before its 429", () => {
    const question = async (app: App) => {
      await (await app.fetch(new Request(`http://localhost/profiles/route-availability?provider=chatgpt&model=${model}&variant=low`))).text()
      await settled()
    }
    /** A turn that asks for no proof, so nothing is read for it. */
    const unbound = async (app: App) => { await (await app.fetch(responses({ ...LUNA, model }))).text() }
    /** One seat a question about room has had read, `agoMs` before the next turn; that turn meets a 429. */
    const readBefore = async (agoMs: number) => {
      const app = await instance([{ used: 20, reads: 100 }])
      await question(app)
      expect(usageReads()).toEqual([0])
      ahead += agoMs
      respond = limited
      return app
    }

    it.each([30_000, 5_000])("is read once more, and proven on the second try: %d ms before", async agoMs => {
      const app = await readBefore(agoMs)
      expect(await turn(app)).toMatchObject({ status: 429, reason: null })
      expect(await turn(app)).toEqual(proven("quota_exhausted", 7200))
      expect(usageReads()).toEqual([0, 0])
      expect(upstreamCalls).toHaveLength(1)
    })

    it("is read once more for ten turns refused at once", async () => {
      const app = await readBefore(30_000)
      const held = heldReads()
      await turn(app)
      const ten = Array.from({ length: 10 }, () => turn(app))
      await until(() => held.open.size > 0)
      await settled()
      expect(usageReads()).toEqual([0, 0])
      held.letGo()
      expect((await Promise.all(ten)).map(({ reason }) => reason)).toEqual(Array(10).fill("quota_exhausted"))
      expect(usageReads()).toEqual([0, 0])
      expect(upstreamCalls).toHaveLength(1)
    })

    /** The usage headers a real 429 states; `credits` is the seat's balance. */
    const stating = (used: number, resetInS: number, credits = "0") => new Response(JSON.stringify({ detail: "usage limit" }), { status: 429, headers: {
      "content-type": "application/json", ...codexWindows([{ minutes: 10080, used, resetInS }]),
      "x-codex-credits-has-credits": credits === "0" ? "False" : "True", "x-codex-credits-unlimited": "False", "x-codex-credits-balance": credits } })
    /**
     * Two turns under way to the seat, the first of them refused by `opening`, which has the seat read once more.
     * A benched seat is sent nothing, so only such a request can be answered while the bench stands.
     */
    const underWay = async (opening: () => Response, reads = 100, weekInS = 7200) => {
      const app = await readBefore(30_000)
      seats = [{ used: 20, reads, weekInS }]
      const answers = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
      respond = (_call, index) => answers[index]!.promise
      const [first, second] = [turn(app), turn(app)]
      await until(() => upstreamCalls.length === 2)
      answers[0]!.resolve(opening())
      await first
      await settled()
      expect(usageReads()).toEqual([0, 0])
      return { app, later: async (response: Response) => { ahead += 1_000; answers[1]!.resolve(response); await second } }
    }
    /** What the next turn proves, which neither waits nor has anything read. */
    const next = async (app: App) => {
      const seen = waits(), before = usageReads()
      try {
        const { reason } = await turn(app)
        await settled()
        expect(seen.begun).toEqual([])
        expect(usageReads()).toEqual(before)
        return reason
      } finally {
        seen.restore()
      }
    }

    it.each<[string, () => Response]>([
      ["that states nothing", limited],
      ["whose headers say spent, as a real one's do", () => stating(100, 7200)],
    ])("is proven by the reading begun since the 429 that benched it, whatever further 429 arrives meanwhile: one %s", async (_name, answer) => {
      const { app, later } = await underWay(answer)
      await later(answer())
      expect(await next(app)).toBe("quota_exhausted")
      expect(usageReads()).toEqual([0, 0])
      expect(upstreamCalls).toHaveLength(2)
    })

    it.each<[string, number, number]>([
      ["room", 40, 7200],
      ["a spent window that has reset already", 100, -60],
    ])("is not proven when the reading since shows %s", async (_name, reads, weekInS) => {
      const { app, later } = await underWay(limited, reads, weekInS)
      await later(limited())
      expect(await next(app)).toBeNull()
    })

    it.each<[string, () => Response]>([
      ["room", () => stating(40, 7200)],
      ["other credits", () => stating(100, 7200, "500")],
    ])("is not proven when a further 429 itself states %s", async (_name, answer) => {
      const { app, later } = await underWay(() => stating(100, 7200))
      await later(answer())
      expect(await next(app)).toBeNull()
    })

    it.each<[string, () => Response]>([
      ["the login", () => refused()],
      ["permission", () => new Response(JSON.stringify({ detail: "Forbidden" }), { status: 403, headers: { "content-type": "application/json" } })],
      ["the model", () => Response.json({ detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.` }, { status: 400 })],
      ["the turn, by a stream that fails", () => new Response(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "r1", status: "failed", error: { code: "server_error", message: "no" } } })}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } })],
    ])("is not proven once a refusal of another kind arrives during the bench: of %s", async (_name, answer) => {
      const { app, later } = await underWay(() => stating(100, 7200))
      expect(await next(app)).toBe("quota_exhausted")
      await later(answer())
      // The same access pushed again: what was refused of it is no longer on record there.
      await pushSeats(app, [pushedSeat(0)])
      expect(await next(app)).toBeNull()
      expect(usageReads()).toEqual([0, 0])
    })

    it.each([[100, "quota_exhausted"], [40, null]] as const)("starts anew with a 429 after the bench: only the reading begun since that one counts, saying %d%%", async (reads, reason) => {
      const { app, later } = await underWay(() => stating(100, 60))
      await later(stating(100, 60))
      expect(await next(app)).toBe("quota_exhausted")
      ahead += 70_000
      seats = [{ used: 20, reads }]
      respond = limited
      await turn(app)
      expect(upstreamCalls).toHaveLength(3)
      expect((await turn(app)).reason).toBe(reason)
      expect(usageReads()).toEqual([0, 0, 0])
    })

    it("stays without room to a question while its reading is older than its last 429, that of a standing bench too", async () => {
      const { app, later } = await underWay(() => stating(100, 5), 40)
      await later(stating(100, 5))
      ahead += 10_000
      const answer = await (await app.fetch(new Request(`http://localhost/profiles/route-availability?provider=chatgpt&model=${model}&variant=low`))).json()
      expect(answer).toMatchObject({ available: false, reason: "refused_since_reading" })
    })

    it("is read once more for a refused turn only, never for a question about room", async () => {
      const app = await readBefore(30_000)
      await unbound(app)
      for (let asked = 0; asked < 3; asked++) { await question(app); ahead += 1_000 }
      expect(usageReads()).toEqual([0])
      expect((await turn(app)).reason).toBe("quota_exhausted")
      expect(usageReads()).toEqual([0, 0])
    })

    it("is left alone while the usage service holds it off after a 429 of its own", async () => {
      const app = await instance([{ used: 20, reads: 100 }])
      const answers = wham
      wham = url => url.endsWith("/wham/usage") ? limited() : undefined
      await question(app)
      wham = answers
      ahead += 1_000
      respond = limited
      const seen = waits()
      try {
        await turn(app)
        expect((await turn(app)).reason).toBeNull()
        await settled()
        expect(seen.begun).toEqual([])
        expect(usageReads()).toEqual([0])
      } finally {
        seen.restore()
      }
      // Its cooldown is over; the two minutes are not.
      ahead += 60_000
      expect((await turn(app)).reason).toBe("quota_exhausted")
      expect(usageReads()).toEqual([0, 0])
    })

    it("is read at once on access pushed since, and that is its only reading", async () => {
      const app = await readBefore(30_000)
      await unbound(app)
      await pushSeats(app, [pushedSeat(0, 1)])
      for (let tries = 0; tries < 3; tries++) { expect((await turn(app)).reason).toBe("quota_exhausted"); ahead += 1_000 }
      expect(whamCalls.map(call => call.authorization)).toEqual([`Bearer ${pushedAccess(0)}`, `Bearer ${pushedAccess(0, 1)}`])
    })

    it.each<[string, number | "held off", string | null]>([
      ["and is proven by that", 100, "quota_exhausted"],
      ["though the running one said it was spent, not by this one", 40, null],
      ["unless the running one ends in a cooldown", "held off", null],
    ])("is read once more after a reading that was running before it, %s", async (_name, later, reason) => {
      const app = await instance([{ used: 20, reads: 100 }])
      const held = heldReads(), answers = wham
      if (later === "held off") wham = url => url.endsWith("/wham/usage") ? limited() : undefined
      await question(app)
      wham = answers
      if (later !== "held off") seats = [{ used: 20, reads: later }]
      ahead += 1_000
      respond = limited
      await turn(app)
      const again = turn(app)
      await settled()
      expect(usageReads()).toEqual([0])
      held.letGo()
      if (later !== "held off") {
        await until(() => usageReads().length === 2)
        held.letGo()
      }
      expect((await again).reason).toBe(reason)
      expect(usageReads()).toEqual(later === "held off" ? [0] : [0, 0])
      expect(upstreamCalls).toHaveLength(1)
    })
  })

  it.each([["alone", []], ["beside a pushed one", [spent]]] as const)("takes a 429 of a seat of the instance's own for its plan once polling says so, and asks for no reading of it: %s", async (_name, pushed) => {
    const app = await instance([{ used: 20, own: true }, ...pushed])
    seats = [{ ...spent, own: true }, ...pushed]
    const seen = waits()
    try {
      respond = limited
      await turn(app)
      ahead += 1_000
      expect((await turn(app)).reason).toBeNull()
      await settled()
      expect(usageReads()).toEqual(pushed.map(() => 1))
      ahead += 30_000
      await (await app.fetch(new Request("http://localhost/v1/usage/quota/all"))).text()
      expect((await turn(app)).reason).toBe("quota_exhausted")
      expect(seen.begun).toEqual([])
      expect(upstreamCalls).toHaveLength(1)
    } finally {
      seen.restore()
    }
  })

  it("reads each access at most every two minutes, however many turns are refused", async () => {
    const app = await instance([spent, spent])
    for (let turns = 0; turns < 5; turns++) { await turn(app); await settled(); ahead += 10_000 }
    expect(usageReads()).toEqual([0, 1])
    ahead += 90_000
    // The readings are older than two minutes now.
    expect((await turn(app)).reason).toBe("quota_exhausted")
    expect(usageReads()).toEqual([0, 1, 0, 1])
    expect(upstreamCalls).toEqual([])
  })

  it("does not read a pool its supervisor keeps out whole", async () => {
    const app = await instance([{ used: 20, managed: "spent" }, { used: 20, managed: "spent" }])
    expect((await turn(app)).reason).toBe("quota_exhausted")
    await settled()
    expect(usageReads()).toEqual([])
  })

  it("proves nothing by a reading of access a push has replaced", async () => {
    const app = await instance([{ ...spent, unreadable: undefined }])
    expect((await turn(app)).reason).toBe("quota_exhausted")
    await pushSeats(app, [pushedSeat(0, 1)])
    seats = [{ ...spent, unreadable: true }]
    expect((await turn(app)).reason).toBeNull()
    expect(whamCalls.map(call => call.authorization)).toEqual([`Bearer ${pushedAccess(0)}`, `Bearer ${pushedAccess(0, 1)}`])
  })

  it.each([true, false])("proves nothing when a push replaces a seat's access while the turn is being refused (replaced=%s)", async replaced => {
    saveSettings({ chatgpt: { creditsPolicy: "reserve" } })
    const app = await instance([{ ...spent, own: true }, spent])
    await turn(app)
    await settled()
    // The turn has the instance's own usage read again before it gives up: the push arrives in that wait.
    ahead += 31_000
    const file = join(process.env.MERIDIAN_CONFIG_DIR!, "injected-tokens.json")
    const next = JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), generation: crypto.randomUUID(), claude: [], chatgpt: [pushedSeat(1, 1)] })
    let arrived = 0
    onUsageRead = seat => {
      if (seat !== 0 || !replaced) return
      arrived++
      writeFileSync(`${file}.next`, next, { mode: 0o600 })
      renameSync(`${file}.next`, file)
    }
    whamCalls = []
    expect((await turn(app)).reason).toBe(replaced ? null : "quota_exhausted")
    expect(usageReads()).toContain(0)
    expect(arrived).toBe(replaced ? 1 : 0)
  })

  it("judges a seat by the push alone when its own login here has lapsed", async () => {
    process.env.MERIDIAN_CHATGPT_STORE_PATH = join(dir, "lapsed.json")
    process.env.MERIDIAN_CREDENTIALS_READONLY = "1"
    try {
      const lapsed = pushedAccess(0, 9)
      writeFileSync(process.env.MERIDIAN_CHATGPT_STORE_PATH, JSON.stringify({ version: 1, accounts: [{
        accountUserId: "user-0__workspace-0", accountId: "workspace-0", email: null, refreshToken: "rt-0",
        accessToken: lapsed, expiresAt: NOW - 1, tokenRotatedAt: null, exchangeStartedAt: null }] }))
      const app = await instance([spent], "owned")
      await turn(app)
      await settled()
      ahead += 1_000
      expect(await turn(app)).toEqual(proven("quota_exhausted", 7200))
      expect(whamCalls.map(call => call.authorization)).not.toContain(`Bearer ${lapsed}`)
    } finally {
      delete process.env.MERIDIAN_CREDENTIALS_READONLY
    }
  })

  it("proves nothing while the access pushed for another seat has been refused", async () => {
    const app = await instance([spent, { used: 20 }])
    respond = () => refused()
    await turn(app)
    upstreamCalls = []
    await turn(app)
    await settled()
    ahead += 1_000
    expect((await turn(app)).reason).toBeNull()
    expect(upstreamCalls).toEqual([])
  })
})
