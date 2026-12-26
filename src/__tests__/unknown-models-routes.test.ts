/**
 * Claude models Meridian has no entry for, through the HTTP layer with a
 * mocked SDK: what puts one on the list, what a withheld one answers on every
 * route, and when it comes back.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import recorded from "./fixtures/sdk-model-answers.json"
import { assistantMessage, blockStop, messageDelta, messageStart, resolveMockSdkSessionId, textBlockStart, textDelta } from "./helpers"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { installModelsMock } from "./modelsMock"
import { installSdkMock } from "./sdkMock"

const NEW = "claude-opus-5-7"
const ANSWERS: Record<string, unknown> = recorded.versions["2.1.354"]
const root = mkdtempSync(join(tmpdir(), "meridian-unknown-models-"))
const executable = join(root, "claude")
writeFileSync(executable, "")
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Models of the turns that ran; questions to the executable are not turns. */
let turns: string[] = []
/** The id each turn's tier is pinned to, which is the one Claude Code sends. */
let servedAs: Array<string | undefined> = []
/** The model Anthropic names on its answer, or null when it knows none by that name. */
let answeredAs: string | null = null
/** Rows the executable lists when asked about a model. */
let rowsFor: (model: string) => unknown = model => ANSWERS[model]
let onAnswer: (() => void) | undefined
const nextAnswer = () => new Promise<void>(resolve => { onAnswer = resolve })

installSdkMock(() => ({
  query: ({ options }: any) => {
    if (options.env.ANTHROPIC_API_KEY === "made-up-by-meridian") {
      return { supportedModels: async () => rowsFor(options.model), close: () => {} }
    }
    return (async function* () {
      turns.push(options.model)
      servedAs.push(options.env[`ANTHROPIC_DEFAULT_${options.model.replace("[1m]", "").toUpperCase()}_MODEL`])
      if (answeredAs === null) throw new Error('API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-opus-55"}}')
      const session_id = resolveMockSdkSessionId(options, "unknown-models")
      const answer = assistantMessage([{ type: "text", text: "ok" }]) as any
      for (const message of [messageStart(), textBlockStart(0), textDelta(0, "ok"), blockStop(0), messageDelta("end_turn"),
        { ...answer, message: { ...answer.message, model: answeredAs } }]) yield { ...message, session_id }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: { tool: () => {}, registerTool: () => ({}) } }),
  tool: () => ({}),
}), "unknown-models-routes.test.ts")
installLoggerMock(() => ({
  claudeLog: (event: string) => { if (event === "unknown_models.answered") onAnswer?.() },
  withClaudeLogContext: (_context: unknown, run: () => unknown) => run(),
}))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: { tool: () => {}, registerTool: () => ({}) } }) }))
installModelsMock(() => ({
  getClaudeAuthStatusAsync: async () => ({ loggedIn: true, subscriptionType: "max" }),
  resolveClaudeExecutableAsync: async () => executable,
  readClaudeVersion: async () => ({ version: "2.1.354" }),
}))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { clearAccountModels } = await import("../proxy/accountModels")
const { CANONICAL_SONNET_MODEL } = await import("../proxy/models")
const { resetActiveProfile } = await import("../proxy/profiles")
const { forgetUnknownModelsForTests } = await import("../proxy/unknownModels")
const { __setFetchOAuthUsageOverride } = await import("../proxy/oauthUsage")
const { configPath } = await import("../configDir")

const FILE = configPath("unknown-models.json")
const PROFILES = ["one", "two"].map(id => ({ id, type: "oauth-token" as const, oauthToken: `token-${id}` }))
const catalog = (...ids: string[]) => ids.map(id => ({ type: "model", id, display_name: id, max_input_tokens: 1_000_000, max_tokens: 128_000 }))
const realFetch = globalThis.fetch
let catalogs: Record<string, unknown[]>
let server: ReturnType<typeof createProxyServer>

const start = () => createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles: PROFILES, defaultProfile: "one" })
const stored = (model: Record<string, unknown>) => {
  writeFileSync(FILE, JSON.stringify({ models: { [NEW]: { firstSeenAt: 1, answer: { version: "2.1.354", known: false }, decision: null, ...model } } }))
  forgetUnknownModelsForTests()
}

beforeEach(async () => {
  rmSync(FILE, { force: true })
  forgetUnknownModelsForTests()
  clearAccountModels()
  await clearSessionCache()
  resetActiveProfile()
  __setFetchOAuthUsageOverride(async () => null)
  turns = []
  servedAs = []
  answeredAs = "claude-sonnet-4-5-20250929"
  rowsFor = model => ANSWERS[model]
  onAnswer = undefined
  catalogs = { "token-one": catalog("claude-opus-5-6"), "token-two": catalog("claude-opus-5-6") }
  globalThis.fetch = Object.assign(async (...[input, init]: Parameters<typeof fetch>): Promise<Response> => {
    if (!String(input).startsWith("https://api.anthropic.com/v1/models")) throw new Error(`unexpected network call in test: ${String(input)}`)
    return Response.json({ data: catalogs[(new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "")] ?? [], has_more: false })
  }, { preconnect: realFetch.preconnect })
  server = start()
})

afterEach(async () => {
  await server.closeBackend?.()
  globalThis.fetch = realFetch
  __setFetchOAuthUsageOverride(null)
  resetActiveProfile()
  rmSync(FILE, { force: true })
  forgetUnknownModelsForTests()
})

const call = (path: string, init?: RequestInit) => Promise.resolve(server.app.fetch(new Request(`http://localhost${path}`, init)))
const json = async (path: string, init?: RequestInit) => {
  const response = await call(path, init)
  return { status: response.status, body: await response.json() as any }
}
const list = async () => (await json("/settings/api/unknown-models")).body
const models = async (profile: string) => (await json("/v1/models", { headers: { "x-meridian-profile": profile } })).body.data.map((model: { id: string }) => model.id)
const send = (path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  json(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
const message = (model: string, extra: Record<string, unknown> = {}) => ({ model, max_tokens: 64, messages: [{ role: "user", content: "hello" }], ...extra })
const decide = (id: string, decision: unknown) =>
  json(`/settings/api/unknown-models/${encodeURIComponent(id)}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision }) })

describe("what puts a model on the list", () => {
  it("an account's catalog, once, and offers it meanwhile", async () => {
    catalogs["token-one"] = catalog("claude-opus-5-6", "claude-haiku-4-5-20251001", `${NEW}-20270101`)
    catalogs["token-two"] = catalog(NEW)
    const answered = nextAnswer()
    expect(await models("one")).toContain(`${NEW}-20270101`)
    expect(await models("two")).toEqual([NEW])
    await answered
    expect(await list()).toEqual({ sdkVersion: "2.1.354", models: [{ id: NEW, knownToSdk: false, firstSeenAt: expect.any(Number), decision: null }] })
    expect((await json("/settings/api/routing")).body.capabilities).toContain("unknown-models-v1")
  })

  it("an answer Anthropic gave as that model", async () => {
    answeredAs = `${NEW}-20270101`
    const answered = nextAnswer()
    expect((await send("/v1/messages", message(NEW))).status).toBe(200)
    await answered
    expect((await list()).models).toMatchObject([{ id: NEW, knownToSdk: false }])
    onAnswer = undefined
  })

  it("never a name that only a request used", async () => {
    answeredAs = null
    for (const stream of [false, true]) {
      const response = await call("/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message("claude-opus-55", { stream })) })
      expect(await response.text()).toContain('"error"')
    }
    answeredAs = "claude-sonnet-4-5-20250929"
    expect((await send("/v1/messages", message("claude-opus-6"))).status).toBe(200)
    expect(turns.length).toBeGreaterThan(2)
    expect((await list()).models).toEqual([])
  })
})

describe("a model of a family Meridian has no tier for", () => {
  it("goes out as itself once an account lists it, streamed or not and through OpenAI's routes", async () => {
    catalogs["token-one"] = catalog("claude-opus-5-6", "claude-novel-1")
    expect(await models("one")).toContain("claude-novel-1")
    for (const stream of [false, true]) for (const [path, body] of [
      ["/v1/messages", message("claude-novel-1", { stream })], ["/v1/chat/completions", message("claude-novel-1", { stream })],
      ["/v1/responses", { model: "claude-novel-1", input: "hello", stream }],
    ] as const) {
      const response = await call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      await response.text()
      expect({ path, stream, status: response.status }).toEqual({ path, stream, status: 200 })
    }
    expect(servedAs).toEqual(Array.from({ length: 6 }, () => "claude-novel-1"))
  })

  it("leaves names no account lists where they were", async () => {
    for (const model of ["claude-novel-2", "gpt-4o", "my-model", "sonnet"]) expect((await send("/v1/messages", message(model))).status).toBe(200)
    expect(new Set(servedAs)).toEqual(new Set([CANONICAL_SONNET_MODEL]))
  })
})

describe("a withheld model", () => {
  const REFUSED = { type: "invalid_request_error", code: "model_withheld", recovery: { kind: "request", retry_at: null, reason: "model_withheld" } }
  beforeEach(() => stored({ decision: "withhold", decidedAt: 2 }))

  it("is refused on every route, streamed or not, however it is spelled", async () => {
    for (const model of [NEW, `${NEW}-20270101`, `${NEW}[1m]`]) for (const stream of [false, true]) {
      for (const [path, body] of [
        ["/v1/messages", message(model, { stream })], ["/messages", message(model, { stream })],
        ["/v1/chat/completions", message(model, { stream })], ["/v1/responses", { model, input: "hello", stream }],
      ] as const) {
        const refused = await send(path, body)
        expect({ path, stream, status: refused.status }).toEqual({ path, stream, status: 400 })
        expect(refused.body.error).toMatchObject(REFUSED)
        expect(refused.body.error.message).toContain(model)
      }
    }
    expect(turns).toEqual([])
    expect((await send("/v1/messages", message("claude-opus-5-6"))).status).toBe(200)
  })

  it("is missing from every model list and still there after a restart", async () => {
    catalogs["token-one"] = catalog("claude-opus-5-6", NEW)
    const lists = async () => [await models("one"), (await json("/v1/models", { headers: { "x-meridian-require": "restricted" } })).body.data.map((model: { id: string }) => model.id)]
    expect(await lists()).toEqual([["claude-opus-5-6"], ["claude-opus-5-6"]])
    await server.closeBackend?.()
    forgetUnknownModelsForTests()
    server = start()
    expect(await lists()).toEqual([["claude-opus-5-6"], ["claude-opus-5-6"]])
    expect((await decide(NEW, "use")).body).toMatchObject({ id: NEW, firstSeenAt: 1, decision: "use", decidedAt: expect.any(Number) })
    expect(await lists()).toEqual([["claude-opus-5-6", NEW], ["claude-opus-5-6", NEW]])
    expect((await send("/v1/messages", message(NEW))).status).toBe(200)
  })

  it("comes back by itself once Claude Code knows it", async () => {
    await server.closeBackend?.()
    stored({ answer: { version: "2.1.300", known: false }, decision: "withhold", decidedAt: 2 })
    rowsFor = model => model !== NEW ? ANSWERS[model]
      : (ANSWERS["claude-opus-5-5"] as Array<Record<string, string>>).map(row => row.value === "claude-opus-5-5" ? { ...row, value: NEW, resolvedModel: NEW, displayName: "Opus 5.7" } : row)
    const answered = nextAnswer()
    server = start()
    await answered
    expect(await list()).toEqual({ sdkVersion: "2.1.354", models: [{ id: NEW, knownToSdk: true, firstSeenAt: 1, decision: null }] })
    expect((await send("/v1/messages", message(NEW))).status).toBe(200)
    expect((await decide(NEW, "withhold")).status).toBe(400)
  })
})

describe("deciding", () => {
  it("takes use or withhold for a listed model only", async () => {
    stored({})
    expect(await decide(NEW, "withhold")).toMatchObject({ status: 200, body: { id: NEW, firstSeenAt: 1, decision: "withhold", decidedAt: expect.any(Number) } })
    for (const bad of ["later", null, undefined, 1]) expect((await decide(NEW, bad)).status).toBe(400)
    for (const id of ["claude-opus-9-9", "claude-opus-5-6", "gpt-6-sol", "__proto__"]) expect((await decide(id, "withhold")).status).toBe(404)
    expect((await list()).models).toMatchObject([{ id: NEW, decision: "withhold" }])
  })
})
