/**
 * `x-meridian-cyber-retry: cvp` through the HTTP layer with a mocked SDK: a
 * cyber refusal before any text or tool call is asked once more of the CVP
 * accounts, the answer continues the refused message, and the conversation
 * stays on the account that answered while its cache is warm.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test"
import { rmSync } from "node:fs"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { installModelsMock } from "./modelsMock"
import { assistantMessage, blockStop, messageDelta, messageStart, parseSSE, resolveMockSdkSessionId, streamEvent, textBlockStart, textDelta, toolUseBlockStart } from "./helpers"

type Script = { readonly messages: readonly any[]; readonly error?: string }

/** Per token, the scripts its next queries play; an empty queue answers. */
let scripts: Record<string, Script[]> = {}
let served: string[] = []
let prompts: string[] = []

const A_DETAILS = { type: "refusal", category: "cyber", cyber_verification: { type: "inactive", reason: "not_enrolled" } }
const B_DETAILS = { type: "refusal", category: "cyber", cyber_verification: { type: "active", tier: "c" } }
const REFUSAL_ERROR = "Claude Code returned an error result: API Error: Opus 5.5's safeguards flagged this message (https://www.anthropic.com/legal/aup).\n\nDetails: `[cyber]`\n\nRequest ID: req_1"
const ANSWER_TEXT = "Here is the analysis."
const B_USAGE = { input_tokens: 4, cache_read_input_tokens: 9000, cache_creation_input_tokens: 300, output_tokens: 20 }

const thinking = (index: number, signature: string, text = "") => [
  streamEvent({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } }),
  ...(text ? [streamEvent({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: text } })] : []),
  streamEvent({ type: "content_block_delta", index, delta: { type: "signature_delta", signature } }),
  blockStop(index),
]
const refusalRow = (details: unknown) => ({
  type: "assistant",
  parent_tool_use_id: null,
  error: "invalid_request",
  uuid: crypto.randomUUID(),
  message: {
    id: "msg_refused", type: "message", role: "assistant", model: "<synthetic>",
    content: [{ type: "text", text: "API Error: safeguards flagged this message" }],
    stop_reason: "refusal", stop_details: details, usage: { input_tokens: 0, output_tokens: 0 },
  },
})

/** Mini's usual refusal: two signed thinking blocks, then the refusal. */
const thinkingRefusal = (details: unknown = A_DETAILS): Script => ({
  messages: [messageStart("msg_a"), ...thinking(0, "sig-a0", "A-THINKING"), ...thinking(1, "sig-a1"), refusalRow(details)],
  error: REFUSAL_ERROR,
})
const textRefusal = (): Script => ({
  messages: [messageStart("msg_a"), textBlockStart(0), textDelta(0, "Let me"), blockStop(0), refusalRow(A_DETAILS)],
  error: REFUSAL_ERROR,
})
const toolRefusal = (): Script => ({
  messages: [messageStart("msg_a"), ...thinking(0, "sig-a0"), toolUseBlockStart(1, "read", "toolu_1"), refusalRow(A_DETAILS)],
  error: REFUSAL_ERROR,
})
const answer = (): Script => ({
  messages: [
    streamEvent({ type: "message_start", message: { id: "msg_b", type: "message", role: "assistant", content: [], model: "claude-opus-5-5", stop_reason: null, usage: B_USAGE } }),
    ...thinking(0, "sig-b0"),
    textBlockStart(1), textDelta(1, ANSWER_TEXT), blockStop(1),
    messageDelta("end_turn"),
    streamEvent({ type: "message_stop" }),
    answerRow(),
  ],
})
function answerRow() {
  const row = assistantMessage([{ type: "thinking", thinking: "", signature: "sig-b0" }, { type: "text", text: ANSWER_TEXT }])
  return { ...row, message: { ...row.message, model: "claude-opus-5-5", usage: B_USAGE } }
}
const failsAfterThinking = (): Script => ({
  messages: [messageStart("msg_b"), ...thinking(0, "sig-b0")],
  error: "API Error: 500 {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"message\":\"Internal server error\"}}",
})

async function promptText(prompt: unknown): Promise<string> {
  if (typeof prompt === "string") return prompt
  const parts: unknown[] = []
  if (prompt && typeof (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function") {
    for await (const message of prompt as AsyncIterable<unknown>) parts.push(message)
  }
  return JSON.stringify(parts)
}

installSdkMock(() => ({
  query: (params: any) => {
    const token = params.options?.env?.CLAUDE_CODE_OAUTH_TOKEN ?? "none"
    served.push(token)
    const script = scripts[token]?.shift() ?? answer()
    const sessionId = resolveMockSdkSessionId(params.options, `cyber-${token}`)
    return (async function* () {
      prompts.push(await promptText(params.prompt))
      for (const message of script.messages) yield { ...message, session_id: sessionId }
      if (script.error) throw new Error(script.error)
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "cyber-retry-integration.test.ts")

installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_context: unknown, run: () => unknown) => run(),
}))

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

installModelsMock(() => ({
  getClaudeAuthStatusAsync: async () => ({ loggedIn: true, subscriptionType: "team" }),
}))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { resetActiveProfile } = await import("../proxy/profiles")
const { clearAccountModels } = await import("../proxy/accountModels")
const { resetCvpAccessCacheForTests } = await import("../proxy/cvpAccess")
const { __setCyberRetryGapForTests } = await import("../proxy/cyberRetry")
const { __setFetchOAuthUsageOverride } = await import("../proxy/oauthUsage")
const { configPath } = await import("../configDir")
const { setSetting } = await import("../settings")
const { telemetryStore } = await import("../telemetry")
type TelemetryRow = import("../telemetry").RequestMetric

const PROFILES = [
  { id: "max", type: "oauth-token" as const, oauthToken: "token-max" },
  { id: "team", type: "oauth-token" as const, oauthToken: "token-team" },
  { id: "team2", type: "oauth-token" as const, oauthToken: "token-team2" },
]
const CVP_READING = [{ id: "claude-opus-5-5", name: "Opus 5.5", badge: { message: "CVP: Defense Access", variant: "neutral" } }]
const SESSION = { "x-opencode-session": "ses-cyber" }
const RETRY = { "x-meridian-cyber-retry": "cvp" }

const realFetch = globalThis.fetch
const savedEnv: Record<string, string | undefined> = {}

type TestApp = ReturnType<typeof createProxyServer>["app"]

async function app(cvpHolders: readonly string[] = ["team", "team2"]): Promise<TestApp> {
  const server = createProxyServer({ port: 0, host: "127.0.0.1", profiles: PROFILES, defaultProfile: "max" }).app
  for (const id of cvpHolders) {
    const response = await server.fetch(new Request(`http://localhost/profiles/${id}/cvp-access`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ models: CVP_READING }),
    }))
    expect(response.status).toBe(200)
  }
  return server
}

const user = (content: string) => ({ role: "user", content })
const FIRST_TURN = [user("triage this sample")]
/** The history OpenCode keeps after a spliced answer: the refused attempt's thinking, then the retry's. */
const afterRetry = (next: string) => [
  ...FIRST_TURN,
  { role: "assistant", content: [
    { type: "thinking", thinking: "A-THINKING", signature: "sig-a0" },
    { type: "thinking", thinking: "", signature: "sig-a1" },
    { type: "thinking", thinking: "", signature: "sig-b0" },
    { type: "text", text: ANSWER_TEXT },
  ] },
  user(next),
]

async function post(target: TestApp, input: {
  headers?: Record<string, string>
  stream?: boolean
  messages?: unknown[]
  model?: string
} = {}): Promise<Response> {
  return target.fetch(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...SESSION, ...input.headers },
    body: JSON.stringify({ model: input.model ?? "claude-opus-5-5", max_tokens: 64, stream: input.stream ?? true, messages: input.messages ?? FIRST_TURN }),
  }))
}

async function events(response: Response) {
  return parseSSE(await response.text())
}

async function refusals(target: TestApp) {
  return await (await target.fetch(new Request("http://localhost/profiles/cyber-refusals"))).json() as {
    refusals: number
    counts: Record<string, number>
    refusedAgainAfterRetry: number
    events: Array<{ outcome: string; profile: string | null; servedBy: string | null; shown: string; afterEarlierRetry: boolean; categorySource: string | null }>
  }
}

beforeEach(async () => {
  scripts = {}
  served = []
  prompts = []
  rmSync(configPath("cvp-access.json"), { force: true })
  rmSync(configPath("organizations.json"), { force: true })
  resetCvpAccessCacheForTests()
  clearAccountModels()
  await clearSessionCache()
  resetActiveProfile()
  telemetryStore.clear()
  setSetting("routingExcludedProfiles", [])
  setSetting("routingManagedExcludedProfiles", [])
  setSetting("cvpProfileOrder", undefined)
  setSetting("cvpActiveProfile", undefined)
  setSetting("cvpManagedExcludedProfiles", undefined)
  __setFetchOAuthUsageOverride(async () => null)
  for (const key of ["MERIDIAN_ROUTING", "MERIDIAN_PROFILE_ORDER"]) savedEnv[key] = process.env[key]
  process.env.MERIDIAN_ROUTING = "active+priority"
  process.env.MERIDIAN_PROFILE_ORDER = "max,team,team2"
  globalThis.fetch = Object.assign(
    async (...args: Parameters<typeof fetch>): Promise<Response> => {
      const url = String(args[0])
      if (!url.startsWith("https://api.anthropic.com/v1/models")) throw new Error(`unexpected network call in test: ${url}`)
      return Response.json({ data: [], has_more: false })
    },
    { preconnect: realFetch.preconnect },
  )
})

afterEach(() => {
  globalThis.fetch = realFetch
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  __setFetchOAuthUsageOverride(null)
  __setCyberRetryGapForTests(undefined)
  setSystemTime()
  resetActiveProfile()
})

describe("x-meridian-cyber-retry: the stream", () => {
  it("continues a thinking-only refusal with the CVP account's answer in the same message", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]

    const response = await post(server, { headers: RETRY })
    const sse = await events(response)

    expect(response.status).toBe(200)
    expect(served).toEqual(["token-max", "token-team"])
    expect(sse.filter(e => e.event === "message_start")).toHaveLength(1)
    expect(sse.some(e => e.event === "error")).toBe(false)
    const starts = sse.filter(e => e.event === "content_block_start").map(e => [e.data.index, (e.data.content_block as any).type])
    expect(starts).toEqual([[0, "thinking"], [1, "thinking"], [2, "thinking"], [3, "text"]])
    expect(sse.filter(e => e.event === "content_block_delta" && (e.data.delta as any).type === "text_delta").map(e => (e.data.delta as any).text).join("")).toBe(ANSWER_TEXT)
    const final = sse.filter(e => e.event === "message_delta").at(-1)!.data as any
    expect(final.delta.stop_reason).toBe("end_turn")
    // The client kept the refused attempt's message_start; the retry's input
    // and cache tokens reach it on the final usage.
    expect(final.usage).toMatchObject({ input_tokens: 4, cache_read_input_tokens: 9000 })
    expect(sse.at(-1)!.event).toBe("message_stop")

    const log = await refusals(server)
    expect(log.counts.retried_served).toBe(1)
    expect(log.events[0]).toMatchObject({ profile: "max", servedBy: "team", shown: "thinking", categorySource: "structured", afterEarlierRetry: false })
  })

  it("leaves a refusal alone without the header, with a pin, and with x-meridian-require", async () => {
    const server = await app()
    for (const headers of [{}, { ...RETRY, "x-meridian-profile": "max" }, { ...RETRY, "x-meridian-require": "cvp" }]) {
      served = []
      scripts["token-max"] = [thinkingRefusal()]
      scripts["token-team"] = [thinkingRefusal(B_DETAILS)]
      const sse = await events(await post(server, { headers, messages: [user(`no retry ${JSON.stringify(headers)}`)] }))
      expect(served).toHaveLength(1)
      expect((sse.filter(e => e.event === "message_delta").at(-1)!.data as any).delta.stop_reason).toBe("refusal")
    }
    expect((await refusals(server)).refusals).toBe(0)
  })

  it("refuses any other header value before routing", async () => {
    const response = await post(await app(), { headers: { "x-meridian-cyber-retry": "always" } })
    expect(response.status).toBe(400)
    expect(served).toEqual([])
  })

  it("does not retry once text or a tool call reached the client", async () => {
    const server = await app()
    scripts["token-max"] = [textRefusal(), toolRefusal()]
    for (const text of ["text first", "tool first"]) {
      const sse = await events(await post(server, { headers: RETRY, messages: [user(text)] }))
      expect((sse.filter(e => e.event === "message_delta").at(-1)!.data as any).delta.stop_reason).toBe("refusal")
    }
    expect(served).toEqual(["token-max", "token-max"])
    const log = await refusals(server)
    expect(log.counts.not_retried_shown).toBe(2)
    expect(log.events.map(e => e.shown)).toEqual(["tool", "text"])
  })

  it("ends with the original refusal when the CVP account refuses too, and asks no third account", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    scripts["token-team"] = [thinkingRefusal(B_DETAILS)]

    const sse = await events(await post(server, { headers: RETRY }))

    expect(served).toEqual(["token-max", "token-team"])
    const final = sse.filter(e => e.event === "message_delta").at(-1)!.data as any
    expect(final.delta).toMatchObject({ stop_reason: "refusal", stop_details: A_DETAILS })
    expect(sse.filter(e => e.event === "message_start")).toHaveLength(1)
    expect((await refusals(server)).counts.retried_refused).toBe(1)
  })

  it("passes the refusal on unchanged when no CVP account can take the retry", async () => {
    const server = await app([])
    scripts["token-max"] = [thinkingRefusal()]

    const sse = await events(await post(server, { headers: RETRY }))

    expect(served).toEqual(["token-max"])
    expect((sse.filter(e => e.event === "message_delta").at(-1)!.data as any).delta.stop_details).toEqual(A_DETAILS)
    expect((await refusals(server)).counts.no_cvp_candidate).toBe(1)
  })

  it("ends honestly when the retry fails after its thinking was shown", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    scripts["token-team"] = [failsAfterThinking()]

    const sse = await events(await post(server, { headers: RETRY }))

    expect(served).toEqual(["token-max", "token-team"])
    const kinds = sse.map(e => e.event)
    expect(kinds.filter(k => k === "message_start")).toHaveLength(1)
    expect(kinds.indexOf("error")).toBeGreaterThan(kinds.lastIndexOf("message_delta"))
    expect(kinds.at(-1)).toBe("message_stop")
    expect((sse.filter(e => e.event === "message_delta").at(-1)!.data as any).delta.stop_reason).not.toBe("end_turn")
    expect((await refusals(server)).counts.retried_failed).toBe(1)
  })

  it("starts no retry when the client leaves between the refusal and the retry", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    const response = await post(server, { headers: RETRY })
    const reader = response.body!.getReader()
    __setCyberRetryGapForTests(async () => { await reader.cancel("client left") })
    while (!(await reader.read().catch(() => ({ done: true }))).done) { /* drain until the cancel */ }

    // The same conversation's next turn waits for the first one's turn lease,
    // so by the time it is served the first request has settled.
    __setCyberRetryGapForTests(undefined)
    expect((await post(server, { messages: [user("after the cancel")], stream: false })).status).toBe(200)

    expect(served).toEqual(["token-max", "token-max"])
    expect((await refusals(server)).counts.cancelled).toBe(1)
  })

  it("benches nothing: the refusing account keeps its work", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    await events(await post(server, { headers: RETRY }))

    const list = await (await server.fetch(new Request("http://localhost/profiles/list"))).json() as { spent?: Array<{ profileId: string }>; exhausted?: Array<{ id: string }> }
    expect(list.spent?.map(s => s.profileId) ?? []).not.toContain("max")
    expect(list.exhausted?.map(e => e.id) ?? []).not.toContain("max")
    expect((await post(server, { headers: { "x-opencode-session": "ses-other" }, stream: false })).status).toBe(200)
    expect(served).toEqual(["token-max", "token-team", "token-max"])
  })

  it("keeps each attempt's tokens on its own account's telemetry row", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    await events(await post(server, { headers: RETRY }))

    const rows = await (await server.fetch(new Request("http://localhost/telemetry/requests"))).json() as TelemetryRow[]
    const retry = rows.find(r => r.profileId === "team")!
    const refused = rows.find(r => r.profileId === "max")!
    expect(retry).toMatchObject({ cyberRetry: "retry", routingRequire: ["cvp"], inputTokens: 4, cacheReadInputTokens: 9000 })
    expect(refused.cyberRetry).toBeUndefined()
    expect(refused.requestId).toBe(retry.requestId)
  })
})

describe("x-meridian-cyber-retry: without a stream", () => {
  it("answers from the CVP account, and passes a refusal on unchanged without the header", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal(), thinkingRefusal()]

    const retried = await post(server, { headers: RETRY, stream: false })
    expect(retried.status).toBe(200)
    expect(JSON.stringify(await retried.json())).toContain(ANSWER_TEXT)
    expect(served).toEqual(["token-max", "token-team"])

    const plain = await post(server, { headers: { "x-opencode-session": "ses-plain" }, stream: false })
    expect(plain.ok).toBe(false)
    expect(served).toEqual(["token-max", "token-team", "token-max"])
    expect((await refusals(server)).counts.retried_served).toBe(1)
  })
})

describe("x-meridian-cyber-retry: the conversation afterwards", () => {
  async function retried(): Promise<TestApp> {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    await events(await post(server, { headers: RETRY }))
    expect(served).toEqual(["token-max", "token-team"])
    served = []
    prompts = []
    return server
  }

  it("stays on the CVP account while the request carries the header", async () => {
    const server = await retried()
    await events(await post(server, { headers: RETRY, messages: afterRetry("go on") }))
    expect(served).toEqual(["token-team"])
    // The refused attempt's thinking never reaches the account as its own.
    expect(prompts.join("\n")).not.toContain("sig-a0")
    expect(prompts.join("\n")).not.toContain("A-THINKING")
  })

  it("goes back without the header, for another model, and once the cache is cold", async () => {
    const withoutHeader = await retried()
    await events(await post(withoutHeader, { messages: afterRetry("no header") }))
    expect(served).toEqual(["token-max"])

    const otherModel = await retried()
    await events(await post(otherModel, { headers: RETRY, model: "claude-sonnet-4-5", messages: afterRetry("other model") }))
    expect(served).toEqual(["token-max"])

    const cold = await retried()
    setSystemTime(new Date(Date.now() + 61 * 60_000))
    await events(await post(cold, { headers: RETRY, messages: afterRetry("cold") }))
    expect(served).toEqual(["token-max"])
  })

  it("goes back when the history no longer continues the CVP account's copy, without sending its thinking", async () => {
    const server = await retried()
    const edited = afterRetry("edited")
    edited[0] = user("a different first message")
    await events(await post(server, { headers: RETRY, messages: edited }))
    expect(served).toEqual(["token-max"])
    expect(prompts.join("\n")).not.toContain("sig-a0")
  })

  it("lets a side call beside the conversation route as usual and keeps the conversation where it is", async () => {
    const server = await retried()
    const title = { ...RETRY, "x-opencode-agent-mode": "subagent", "x-opencode-agent-name": "title" }
    await events(await post(server, { headers: title, messages: [user("Generate a title for this conversation")] }))
    expect(served).toEqual(["token-max"])
    await events(await post(server, { headers: RETRY, messages: afterRetry("main again") }))
    expect(served).toEqual(["token-max", "token-team"])
  })

  it("counts a refusal on the way back, once the affinity has ended", async () => {
    const server = await retried()
    setSystemTime(new Date(Date.now() + 61 * 60_000))
    scripts["token-max"] = [thinkingRefusal()]
    await events(await post(server, { headers: RETRY, messages: afterRetry("back on max") }))
    expect(served).toEqual(["token-max", "token-team"])
    const log = await refusals(server)
    expect(log.refusedAgainAfterRetry).toBe(1)
    expect(log.events[0]!.afterEarlierRetry).toBe(true)
  })

  it("publishes no assignment: priority routing keeps the conversation's own account", async () => {
    process.env.MERIDIAN_ROUTING = "priority"
    const server = await retried()
    await events(await post(server, { messages: afterRetry("priority, no header") }))
    expect(served).toEqual(["token-max"])
  })
})
