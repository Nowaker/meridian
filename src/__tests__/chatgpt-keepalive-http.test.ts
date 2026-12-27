/**
 * ChatGPT keepalive through the real HTTP stack: a proxy follows a synthetic
 * seat store and chatgpt.com is an in-process fake at the fetch boundary.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, setSystemTime } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installLoggerMock } from "./loggerMock"
import { installSdkMock } from "./sdkMock"

installSdkMock(() => ({
  query: () => (async function* () {})(), createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }), tool: () => ({}),
}), "chatgpt-keepalive-http.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn() }))

const workDir = mkdtempSync(join(tmpdir(), "chatgpt-keepalive-http-"))
const poolPath = join(workDir, "oc-codex-multi-auth-accounts.json")
writeFileSync(poolPath, JSON.stringify({
  version: 3, activeIndex: 0,
  accounts: ["a", "b"].map(id => ({ accountUserId: `user-${id}`, accountId: `acct-${id}`, email: `${id}@example.test`, accessToken: `synthetic-${id}`, expiresAt: Date.now() + 86_400_000, enabled: true })),
}))
const ENV = { MERIDIAN_CHATGPT_CREDENTIALS: "follow-external", MERIDIAN_CODEX_POOL_PATH: poolPath, MERIDIAN_CACHE_KEEPALIVE: undefined, MERIDIAN_CACHE_KEEPALIVE_MAX_BEATS: undefined } as const
const savedEnv = Object.fromEntries(Object.keys(ENV).map(key => [key, process.env[key]]))
for (const [key, value] of Object.entries(ENV)) if (value === undefined) delete process.env[key]; else process.env[key] = value

const { createProxyServer } = await import("../proxy/server")
const { telemetryStore } = await import("../telemetry")
const { saveSettings } = await import("../settings")

const MIN = 60_000
interface Call { readonly body: any; readonly seat: string | null }
const originalFetch = globalThis.fetch
let calls: Call[] = []
let upstream: (call: Call) => Response
let start = 0

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
const stream = (cached: number, input = 80_000) => new Response([
  event("response.output_text.delta", { output_index: 0, delta: "Hello" }),
  event("response.completed", { response: { id: "resp", model: "gpt-6.2-sol", status: "completed", output: [], usage: { input_tokens: input, input_tokens_details: { cached_tokens: cached }, output_tokens: 5 } } }),
].join(""), { headers: { "content-type": "text/event-stream", "x-codex-primary-used-percent": "20", "x-codex-primary-window-minutes": "10080", "x-codex-primary-reset-at": String(Math.round(start / 1000) + 3 * 86_400) } })
/** New with every request, whatever it is: its id and how long its stages took. */
const PER_REQUEST = new Set(["x-request-id", "server-timing"])
const isPing = (call: Call) => call.body.tool_choice === "none"

beforeAll(() => {
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!url.startsWith("https://chatgpt.com/")) return originalFetch(input, init)
    if (!url.endsWith("/codex/responses")) return new Response("{}", { status: 503 })
    const call = { body: JSON.parse(String(init?.body)), seat: new Headers(init?.headers).get("chatgpt-account-id") }
    calls.push(call)
    return upstream(call)
  }, { preconnect: originalFetch.preconnect })
})
afterAll(() => {
  globalThis.fetch = originalFetch
  for (const [key, value] of Object.entries(savedEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value
  rmSync(workDir, { recursive: true, force: true })
  mock.restore()
})
beforeEach(() => {
  start = Date.now()
  calls = []
  upstream = () => stream(79_000)
  telemetryStore.clear()
  saveSettings({ integrations: { codexUsage: false }, cacheKeepalive: true, routingExcludedProfiles: undefined, usageReserves: {} } as never)
})
afterEach(() => {
  setSystemTime()
  saveSettings({ cacheKeepalive: undefined, routingExcludedProfiles: undefined, usageReserves: {} } as never)
})

function rig() {
  const proxy = createProxyServer({ port: 0, host: "127.0.0.1", silent: true })
  let turns = 0
  const turn = async (headers: Record<string, string> = {}, over: Record<string, unknown> = {}) => {
    const res = await proxy.app.fetch(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-affinity": "ses_main", "x-opencode-session-id": "ses_main", ...headers },
      body: JSON.stringify({
        model: "gpt-6.2-sol", instructions: "", store: false, stream: true, include: ["reasoning.encrypted_content"], prompt_cache_key: "ses_main", service_tier: "priority",
        reasoning: { effort: "high" }, tool_choice: "auto", tools: [{ type: "function", name: "read" }],
        input: [{ role: "user", content: [{ type: "input_text", text: `turn ${++turns}` }] }], ...over,
      }),
    }))
    return { status: res.status, headers: [...res.headers].filter(([name]) => !PER_REQUEST.has(name)).sort(), text: await res.text() }
  }
  return {
    ...proxy, turn,
    long: async (headers?: Record<string, string>, over?: Record<string, unknown>) => { for (let i = 0; i < 11; i++) await turn(headers, over) },
    /** One tick at `minute`, and every beat it started settled. */
    tickAt: async (minute: number) => {
      setSystemTime(new Date(start + minute * MIN))
      proxy.tickCacheKeepalive!()
      while (proxy.getInFlightCount!() > 0) await new Promise<void>(resolve => setImmediate(resolve))
    },
    json: async (path: string) => await (await proxy.app.fetch(new Request(`http://localhost${path}`))).json() as any,
  }
}

describe("a conversation left alone", () => {
  it("gets its last request again on its last seat, and it counts as cost and not as a turn", async () => {
    const { long, tickAt, json } = rig()
    await long()
    const last = calls.at(-1)!
    await tickAt(24)
    expect(calls.filter(isPing)).toEqual([])
    await tickAt(26)
    const [ping, ...more] = calls.filter(isPing)
    expect(more).toEqual([])
    expect(ping!.seat).toBe(last.seat)
    expect(ping!.body).toEqual({ ...last.body, tool_choice: "none", input: [...last.body.input, { type: "message", role: "user", content: [{ type: "input_text", text: "Reply with OK." }] }] })
    expect(ping!.body.service_tier).toBe("priority")

    const rows = telemetryStore.getRecent({ limit: 50 })
    expect(rows.filter(row => row.requestSource === "cache-keepalive")).toMatchObject([
      { adapter: "chatgpt", purpose: "keepalive", clientSessionId: "ses_main", status: 200, error: null, inputTokens: 1_000, cacheReadInputTokens: 79_000, outputTokens: 5 },
    ])
    expect(rows).toHaveLength(12)
    expect((await json("/telemetry/summary")).totalRequests).toBe(11)
    const { session } = await json("/profiles/sessions?session=ses_main")
    expect(session.warmUntil - start).toBeGreaterThanOrEqual(56 * MIN)
    expect((await json("/settings/api/cache-keepalive")).chatgpt).toMatchObject({ sessions: 1, keptBytes: JSON.stringify(last.body).length, maxKeptBytes: 200_000_000, maxBeats: 2, beats: { found: 1, missed: 0, failed: 0 } })
    await tickAt(52)
    await tickAt(78)
    expect(calls.filter(isPing)).toHaveLength(2)
  })

  it("looks the same to its client with beats and without", async () => {
    const run = async (on: boolean) => {
      calls = []
      setSystemTime(new Date(start))
      saveSettings({ cacheKeepalive: on })
      const { long, turn, tickAt } = rig()
      await long()
      await tickAt(26)
      const after = await turn()
      return { pings: calls.filter(isPing).length, after, sent: calls.filter(call => !isPing(call)) }
    }
    const on = await run(true)
    const off = await run(false)
    expect([on.pings, off.pings]).toEqual([1, 0])
    expect(on.after).toEqual(off.after)
    expect(on.sent).toEqual(off.sent)
  })
})

describe("a beat that is refused", () => {
  it.each([429, 401])("with %i benches no seat, moves nobody and ends the pause's beats", async status => {
    const { long, turn, tickAt, json } = rig()
    await long()
    const seat = calls.at(-1)!.seat
    upstream = call => isPing(call) ? Response.json({ error: { type: "usage_limit_reached" } }, { status, headers: { "x-codex-primary-used-percent": "100", "x-codex-primary-window-minutes": "10080", "x-codex-primary-reset-at": String(Math.round(start / 1000) + 86_400) } }) : stream(79_000)
    await tickAt(26)
    await tickAt(27)
    expect(calls.filter(isPing)).toHaveLength(1)
    expect((await json("/settings/api/cache-keepalive")).chatgpt).toMatchObject({ sessions: 0, beats: { found: 0, missed: 0, failed: 1 } })
    expect(telemetryStore.getRecent({ limit: 1 })).toMatchObject([{ requestSource: "cache-keepalive", status: 0 }])
    expect((await turn()).status).toBe(200)
    expect(calls.at(-1)!.seat).toBe(seat)
  })
})

describe("no beat", () => {
  it.each([
    ["a subagent", { "x-parent-session-id": "ses_parent" }, {}],
    ["a client that names no session of its own", { "x-opencode-session-id": "" }, {}],
    ["work pinned to a seat", { "x-meridian-profile": "user-a" }, {}],
    ["a request without tools", {}, { tools: undefined }],
  ])("goes to %s", async (_name, headers, over) => {
    const { long, tickAt, json } = rig()
    await long(headers, over)
    expect(calls).toHaveLength(11)
    expect((await json("/settings/api/cache-keepalive")).chatgpt.sessions).toBe(0)
    await tickAt(26)
    expect(calls).toHaveLength(11)
  })

  it("goes to a seat that takes no work or is held at its reserve", async () => {
    const { long, tickAt } = rig()
    await long()
    const seat = telemetryStore.getRecent({ limit: 1 })[0]!.profileId!
    saveSettings({ routingExcludedProfiles: [seat] })
    await tickAt(26)
    saveSettings({ routingExcludedProfiles: [], usageReserves: { [seat]: { seven_day: { floor: 10, ceiling: 10 } } } })
    await tickAt(27)
    expect(calls.filter(isPing)).toEqual([])
    saveSettings({ usageReserves: {} })
    await tickAt(28)
    expect(calls.filter(isPing)).toHaveLength(1)
  })

  it("goes out while the switch is off, and nothing is kept", async () => {
    saveSettings({ cacheKeepalive: false })
    const { long, tickAt, json } = rig()
    await long()
    await tickAt(26)
    expect(calls.filter(isPing)).toEqual([])
    expect(await json("/settings/api/cache-keepalive")).toMatchObject({ mode: "off", chatgpt: { sessions: 0, keptBytes: 0 } })
  })
})
