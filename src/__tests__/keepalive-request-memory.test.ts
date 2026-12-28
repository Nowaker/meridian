/**
 * Keepalive tracks a conversation for hours. What it keeps must not lead back
 * to the request it came from: a finished request, with its body, has to be
 * garbage while the session is still tracked. Through the whole server, for
 * both providers.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, setSystemTime } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeRequest, resolveMockSdkSessionId, streamEvent } from "./helpers"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { installSdkMock } from "./sdkMock"

/** Beats by the session they resumed. The options themselves are not kept here: they lead to the request. */
const beats: string[] = []
let sdkSessions = 0

installSdkMock(() => ({
  query: ({ options }: { options: Record<string, any> }) => {
    const beat = options.persistSession === false
    if (beat) beats.push(options.resume)
    const session_id = resolveMockSdkSessionId(options, `sdk-${++sdkSessions}`)
    const usage = { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: beat ? 20_000 : 0, cache_creation_input_tokens: beat ? 0 : 20_000,
      cache_creation: { ephemeral_1h_input_tokens: beat ? 0 : 20_000, ephemeral_5m_input_tokens: 0 } }
    const message = { id: `msg-${sdkSessions}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", usage }
    return (async function* () {
      yield { ...streamEvent({ type: "message_start", message: { ...message, content: [], stop_reason: null } }), session_id }
      yield { type: "assistant", uuid: `uuid-${message.id}`, message: { ...message, content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }, session_id }
      yield { type: "result", subtype: "success", result: "done", session_id, usage }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "oc", instance: { tool: () => {}, registerTool: () => ({}) } }),
  tool: () => ({}),
}), "keepalive-request-memory.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn() }))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }) }))

const root = mkdtempSync(join(tmpdir(), "meridian-keepalive-memory-"))
const ENV = { MERIDIAN_CACHE_KEEPALIVE: "1", MERIDIAN_CHATGPT_CREDENTIALS: "follow-external", MERIDIAN_CODEX_POOL_PATH: join(root, "pool.json"), MERIDIAN_ROUTING: undefined } as const
const savedEnv = new Map(Object.keys(ENV).map(key => [key, process.env[key]]))
for (const [key, value] of Object.entries(ENV)) if (value === undefined) delete process.env[key]; else process.env[key] = value

const { createProxyServer } = await import("../proxy/server")
const { setSessionStoreDir } = await import("../proxy/sessionStore")

const SESSIONS = 8
const COLLECT_WITHIN_MS = 10_000
const TEST_TIMEOUT_MS = 30_000
const MARK = "request-memory-marker "
const originalFetch = globalThis.fetch
const originalParse = JSON.parse
let parsedBodies: WeakRef<object>[] = []

beforeAll(() => {
  setSessionStoreDir(join(root, "sessions"))
  writeFileSync(ENV.MERIDIAN_CODEX_POOL_PATH, JSON.stringify({ version: 3, activeIndex: 0, accounts: [
    { accountUserId: "user-a", accountId: "acct-a", email: "a@example.test", accessToken: "synthetic-a", expiresAt: Date.now() + 86_400_000, enabled: true },
  ] }))
  // The server parses the body itself; this is where a test can take hold of the object without keeping it.
  JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    const value = originalParse(text, reviver)
    if (typeof text === "string" && text.includes(MARK) && value && typeof value === "object") parsedBodies.push(new WeakRef(value))
    return value
  }) as typeof JSON.parse
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!url.startsWith("https://chatgpt.com/")) return originalFetch(input, init)
    if (!url.endsWith("/codex/responses")) return new Response("{}", { status: 503 })
    const response = { id: "resp", model: "gpt-6.2-sol", status: "completed", output: [], usage: { input_tokens: 80_000, input_tokens_details: { cached_tokens: 79_000 }, output_tokens: 5 } }
    return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`, { headers: { "content-type": "text/event-stream" } })
  }, { preconnect: originalFetch.preconnect })
})
afterEach(() => { setSystemTime(); parsedBodies = []; beats.length = 0; delete process.env.MERIDIAN_ROUTING })
afterAll(() => {
  JSON.parse = originalParse
  globalThis.fetch = originalFetch
  setSessionStoreDir(null)
  for (const [key, value] of savedEnv) if (value === undefined) delete process.env[key]; else process.env[key] = value
  rmSync(root, { recursive: true, force: true })
  mock.restore()
})

type Proxy = ReturnType<typeof createProxyServer>

/** Sends one request, and returns the only references that are left of it. */
async function send(proxy: Proxy, path: string, headers: Record<string, string>, body: object): Promise<WeakRef<object>> {
  const request = new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
  const response = await proxy.app.fetch(request)
  expect(response.status).toBe(200)
  await response.text()
  return new WeakRef(request)
}

const alive = (refs: readonly WeakRef<object>[]) => refs.filter(ref => ref.deref() !== undefined).length

/** Collects until the requests are gone. The collector scans the stack conservatively, so one may be held by chance. */
async function expectCollected(proxy: Proxy, requests: readonly WeakRef<object>[]): Promise<void> {
  const deadline = performance.now() + COLLECT_WITHIN_MS
  while (performance.now() < deadline) {
    // A turn of the event loop lets go of the WeakRefs it has read, and settles what a request does after its answer.
    await new Promise<void>(resolve => setImmediate(resolve))
    Bun.gc(true)
    if (proxy.getInFlightCount!() === 0 && alive(requests) <= 1 && alive(parsedBodies) <= 1) break
  }
  expect(parsedBodies.length).toBeGreaterThanOrEqual(requests.length)
  expect({ requests: Math.max(1, alive(requests)), bodies: Math.max(1, alive(parsedBodies)) }).toEqual({ requests: 1, bodies: 1 })
}

const claudeTurn = (proxy: Proxy, session: string) => send(proxy, "/v1/messages", { "x-opencode-session": session }, makeRequest({
  stream: false, tools: [{ name: "read", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
  messages: [{ role: "user", content: MARK + session }],
}))

describe("a finished request is garbage while its session is kept warm", () => {
  it.each(["one account", "active+priority"])("Claude, %s", async mode => {
    const dirs = ["a", "b"].map(id => ({ id, claudeConfigDir: join(root, mode.replace(" ", "-"), id) }))
    for (const { claudeConfigDir } of dirs) mkdirSync(claudeConfigDir, { recursive: true })
    if (mode === "active+priority") process.env.MERIDIAN_ROUTING = mode
    const proxy = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, ...(mode === "active+priority" ? { profiles: dirs } : {}) })
    const start = Date.now()
    const requests: WeakRef<object>[] = []
    for (let i = 0; i < SESSIONS; i++) requests.push(await claudeTurn(proxy, `ses_${mode[0]}_${i}`))
    await expectCollected(proxy, requests)

    // Still tracked: the next beat runs.
    setSystemTime(new Date(start + 56 * 60_000))
    proxy.tickCacheKeepalive!()
    while (proxy.getInFlightCount!() > 0) await new Promise<void>(resolve => setImmediate(resolve))
    expect(beats).toHaveLength(1)
  }, TEST_TIMEOUT_MS)

  it("ChatGPT", async () => {
    const proxy = createProxyServer({ port: 0, host: "127.0.0.1", silent: true })
    const requests: WeakRef<object>[] = []
    for (let i = 0; i < SESSIONS; i++) for (let turn = 0; turn < 11; turn++) {
      requests.push(await send(proxy, "/v1/responses", { "x-opencode-session-id": `ses_g_${i}`, "x-session-affinity": `ses_g_${i}` }, {
        model: "gpt-6.2-sol", instructions: "", store: false, stream: true, prompt_cache_key: `ses_g_${i}`, tools: [{ type: "function", name: "read" }],
        input: [{ role: "user", content: [{ type: "input_text", text: `${MARK}${turn}` }] }],
      }))
    }
    await expectCollected(proxy, requests)
    const settings = await (await proxy.app.fetch(new Request("http://localhost/settings/api/cache-keepalive"))).json() as { chatgpt: { sessions: number } }
    expect(settings.chatgpt.sessions).toBe(SESSIONS)
  }, TEST_TIMEOUT_MS)
})
