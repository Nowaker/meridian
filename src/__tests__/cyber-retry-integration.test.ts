/**
 * `x-meridian-cyber-retry: cvp` through the HTTP layer with a mocked SDK: a
 * cyber refusal before any text or tool call is asked once more of the CVP
 * accounts, the answer continues the refused message, and the conversation
 * stays on the account that answered while its cache is warm.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test"
import { rmSync } from "node:fs"
import { connect } from "node:net"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { installModelsMock } from "./modelsMock"
import { assistantMessage, blockStop, messageDelta, messageStart, parseSSE, resolveMockSdkSessionId, streamEvent, textBlockStart, textDelta, toolUseBlockStart } from "./helpers"

type Script = { readonly messages: readonly any[]; readonly error?: string }

/** Per token, the scripts its next queries play; an empty queue answers. */
let scripts: Record<string, Script[]> = {}
let served: string[] = []
/** Tokens whose every query is refused with a 429 before anything is shown (Meridian's own retries included). */
let limited = new Set<string>()
const LIMIT_ERROR = "429 Too Many Requests - rate limit exceeded"
let prompts: string[] = []
/** Each query's account and the transcript it resumed. */
let queries: Array<{ token: string; resume: string | undefined; sessionId: string | undefined; refusalOff: [string | undefined, string | undefined] }> = []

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
/**
 * What Claude Code 2.1.354 does with a refusal: within the same query it asks
 * the same account again with its refusal reminder, which is refused again or
 * answered (a declined or watered-down version).
 */
const cliRetriesItself = (second: "refused" | "answered", details: unknown = A_DETAILS): Script => ({
  messages: [
    messageStart("msg_a"), ...thinking(0, "sig-a0", "A-THINKING"), ...thinking(1, "sig-a1"),
    streamEvent({ type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null, stop_details: details }, usage: { output_tokens: 0 } }),
    streamEvent({ type: "message_stop" }),
    refusalRow(details),
    messageStart("msg_a2"), ...thinking(0, "sig-a2", "A2-THINKING"),
    ...(second === "refused"
      ? [
          streamEvent({ type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null, stop_details: A_DETAILS }, usage: { output_tokens: 0 } }),
          streamEvent({ type: "message_stop" }),
          refusalRow(A_DETAILS),
        ]
      : [
          textBlockStart(1), textDelta(1, "WATERED-DOWN"), blockStop(1), messageDelta("end_turn"), streamEvent({ type: "message_stop" }),
          { ...assistantMessage([{ type: "text", text: "WATERED-DOWN" }]), message: { ...assistantMessage([]).message, content: [{ type: "text", text: "WATERED-DOWN" }], model: "claude-opus-5-5" } },
        ]),
  ],
  ...(second === "refused" ? { error: REFUSAL_ERROR } : {}),
})

function answerRow() {
  const row = assistantMessage([{ type: "thinking", thinking: "", signature: "sig-b0" }, { type: "text", text: ANSWER_TEXT }])
  return { ...row, message: { ...row.message, model: "claude-opus-5-5", usage: B_USAGE } }
}
/** The account's limit runs out after the message started, as a 429 inside the stream. */
const limitInStream = (): Script => ({
  messages: [messageStart("msg_limit"), ...thinking(0, "sig-limit")],
  error: LIMIT_ERROR,
})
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
    queries.push({ token, resume: params.options?.resume, sessionId: params.options?.sessionId, refusalOff: [params.options?.env?.CLAUDE_CODE_DISABLE_REFUSAL_RETRY, params.options?.env?.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK] })
    const script: Script = limited.has(token) ? { messages: [], error: LIMIT_ERROR } : scripts[token]?.shift() ?? answer()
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
const { __setCyberRetryFrameForTests, __setCyberRetryGapForTests, __setCyberRetryPingMsForTests } = await import("../proxy/cyberRetry")
const { createPriorityAttestation } = await import("../../plugin/priority-attestation")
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

const finalDelta = (sse: Awaited<ReturnType<typeof events>>) => sse.filter(e => e.event === "message_delta").at(-1)!.data as any
const streamError = (sse: Awaited<ReturnType<typeof events>>) => (sse.find(e => e.event === "error")!.data as any).error
const outcomeLine = (outcome: string) => `\n\n[cyber-retry: ${outcome}]`

/** A conversation's history after `answers` turns the CVP account answered, ending with `next`. */
function laterTurn(answers: number, next: string) {
  const history: unknown[] = afterRetry("turn 2").slice(0, -1)
  for (let turn = 2; turn <= answers; turn++) history.push(user(`turn ${turn}`), { role: "assistant", content: [{ type: "text", text: ANSWER_TEXT }] })
  return [...history, user(next)]
}

const ATTESTATION_KEY = Buffer.alloc(32, 0x5c)
let attestedAt = Math.floor(Date.now() / 1000)
/** The headers of a human turn OpenCode's plugin signed: they give the conversation a durable route. */
function trustedTurn(sessionId: string, humanMessageId: string): Record<string, string> {
  attestedAt += 1
  const token = createPriorityAttestation({ generation: "oc1", sessionId, agentId: "build", humanMessageId, issuedAt: attestedAt }, ATTESTATION_KEY)
  if (!token) throw new Error("could not sign the test turn")
  return {
    "x-opencode-session": sessionId,
    "x-opencode-request": humanMessageId,
    "x-opencode-agent-name": "build",
    "x-opencode-agent-mode": "primary",
    "x-meridian-opencode-turn": token,
  }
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
  limited = new Set()
  served = []
  prompts = []
  queries = []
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
  for (const key of ["MERIDIAN_ROUTING", "MERIDIAN_PROFILE_ORDER", "MERIDIAN_OPENCODE_ATTESTATION_KEY", "MERIDIAN_RATE_LIMIT_BASE_DELAY_MS"]) savedEnv[key] = process.env[key]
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
  __setCyberRetryFrameForTests(undefined)
  __setCyberRetryPingMsForTests(undefined)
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

  it("retries a refusal that showed nothing at all, not even a message", async () => {
    const server = await app()
    scripts["token-max"] = [{ messages: [refusalRow(A_DETAILS)], error: REFUSAL_ERROR }]

    const response = await post(server, { headers: RETRY })
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const sse = await events(response)

    expect(served).toEqual(["token-max", "token-team"])
    expect(sse.filter(e => e.event === "message_start")).toHaveLength(1)
    expect(sse.some(e => e.event === "error")).toBe(false)
    expect(finalDelta(sse).delta.stop_reason).toBe("end_turn")
    expect((await refusals(server)).events[0]).toMatchObject({ outcome: "retried_served", shown: "none", servedBy: "team" })
  })

  it("records a retry that fails to start exactly once, and leaves the refusal as it was", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal(), thinkingRefusal()]
    __setCyberRetryGapForTests(async () => { throw new Error("the retry could not start") })

    const sse = await events(await post(server, { headers: RETRY }))
    expect(finalDelta(sse).delta).toMatchObject({ stop_reason: "refusal", stop_details: A_DETAILS })
    const plain = await post(server, { headers: { ...RETRY, "x-opencode-session": "ses-crash-plain" }, stream: false })
    expect(plain.ok).toBe(false)

    expect(served).toEqual(["token-max", "token-max"])
    const log = await refusals(server)
    expect(log.refusals).toBe(2)
    expect(log.counts.retried_failed).toBe(2)
  })

  it("counts a served retry as served when the client leaves right after its message_stop", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    let leave: () => void = () => {}
    const clientLeft = new Promise<void>(resolve => { leave = resolve })
    // The relay waits after the retry's message_stop until the client is gone,
    // so the client leaves before the relayed response ends.
    __setCyberRetryFrameForTests(async frame => { if (frame.includes("message_stop")) await clientLeft })

    const response = await post(server, { headers: RETRY })
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let text = ""
    while (!text.includes("event: message_stop")) {
      const chunk = await reader.read()
      if (chunk.done) break
      text += decoder.decode(chunk.value, { stream: true })
    }
    expect(text).toContain("event: message_stop")
    await reader.cancel("done reading")
    leave()

    // The conversation's next turn waits for this one's lease, so the
    // retry has settled by the time it is served.
    await events(await post(server, { headers: RETRY, messages: afterRetry("after the early close") }))
    expect(served).toEqual(["token-max", "token-team", "token-team"])
    const log = await refusals(server)
    expect(log.refusals).toBe(1)
    expect(log.counts.retried_served).toBe(1)
  })

  it("counts a served retry as served when a real client closes its socket at message_stop", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    // The relay waits after the retry's message_stop until the server has seen
    // the client's socket close, so the abort lands before the response ends.
    __setCyberRetryFrameForTests(async (frame, signal) => {
      if (!frame.includes("message_stop") || signal.aborted) return
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
    })
    const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => server.fetch(request) })
    try {
      const port = listener.port
      if (port === undefined) throw new Error("the loopback listener has no port")
      const body = JSON.stringify({ model: "claude-opus-5-5", max_tokens: 64, stream: true, messages: FIRST_TURN })
      const headers = { "Content-Type": "application/json", ...SESSION, ...RETRY, Host: `127.0.0.1:${port}`, "Content-Length": String(Buffer.byteLength(body)) }
      const socket = connect(port, "127.0.0.1")
      const sawStop = new Promise<boolean>((resolve, reject) => {
        let text = ""
        socket.on("data", chunk => {
          text += chunk.toString()
          // The client drops the connection the moment the message ends.
          if (text.includes("event: message_stop")) { socket.destroy(); resolve(true) }
        })
        socket.on("error", reject)
        socket.on("close", () => resolve(text.includes("event: message_stop")))
      })
      socket.write(`POST /v1/messages HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${body}`)
      expect(await sawStop).toBe(true)

      // The conversation's next turn waits for this one's lease, so the
      // retry has settled by the time it is served. Served elsewhere, it
      // would mean the abort evicted the CVP account's copy.
      await events(await post(server, { headers: RETRY, messages: afterRetry("after the socket closed") }))
      expect(served).toEqual(["token-max", "token-team", "token-team"])
      const log = await refusals(server)
      expect(log.refusals).toBe(1)
      expect(log.counts.retried_served).toBe(1)
    } finally {
      listener.stop(true)
    }
  })

  for (const second of ["refused", "answered"] as const) {
    it(`takes the first refusal before Claude Code asks the same account again (its second try ${second})`, async () => {
      const server = await app()
      scripts["token-max"] = [cliRetriesItself(second)]

      const sse = await events(await post(server, { headers: RETRY }))
      const text = JSON.stringify(sse)

      expect(served).toEqual(["token-max", "token-team"])
      expect(sse.filter(e => e.event === "message_start")).toHaveLength(1)
      expect(sse.filter(e => e.event === "content_block_start").map(e => [e.data.index, (e.data.content_block as any).type]))
        .toEqual([[0, "thinking"], [1, "thinking"], [2, "thinking"], [3, "text"]])
      expect(text).toContain("A-THINKING")
      expect(text).not.toContain("A2-THINKING")
      expect(text).not.toContain("WATERED-DOWN")
      expect(finalDelta(sse).delta.stop_reason).toBe("end_turn")
      expect((await refusals(server)).events[0]).toMatchObject({ outcome: "retried_served", servedBy: "team", takenAtFirst: true })
    })
  }

  it("takes the first refusal without a stream too", async () => {
    const server = await app()
    scripts["token-max"] = [cliRetriesItself("answered")]
    const response = await post(server, { headers: RETRY, stream: false })
    expect(response.status).toBe(200)
    const body = JSON.stringify(await response.json())
    expect(body).toContain(ANSWER_TEXT)
    expect(body).not.toContain("WATERED-DOWN")
    expect(served).toEqual(["token-max", "token-team"])
    expect((await refusals(server)).events[0]).toMatchObject({ outcome: "retried_served", takenAtFirst: true })
  })

  // Two tests, not one: the CVP readings app() stores are on disk and only
  // beforeEach clears them, so an app([]) after app() still sees CVP holders.
  it("leaves Claude Code's own second try alone without the header", async () => {
    const plain = await app()
    scripts["token-max"] = [cliRetriesItself("answered")]
    expect(JSON.stringify(await events(await post(plain, { messages: [user("no header")] })))).toContain("WATERED-DOWN")
    expect(served).toEqual(["token-max"])
  })

  it("leaves Claude Code's own second try alone without a CVP account to retry on", async () => {
    const noCvp = await app([])
    scripts["token-max"] = [cliRetriesItself("answered")]
    expect(JSON.stringify(await events(await post(noCvp, { headers: { ...RETRY, "x-opencode-session": "ses-no-cvp" }, messages: [user("no cvp account")] })))).toContain("WATERED-DOWN")
    expect(served).toEqual(["token-max"])
    expect((await refusals(noCvp)).refusals).toBe(0)
  })

  it("says nothing about a retry when Claude Code's own second try ends in a 429 the client receives", async () => {
    process.env.MERIDIAN_RATE_LIMIT_BASE_DELAY_MS = "1"
    const server = await app([])
    const limitRow = {
      type: "assistant", parent_tool_use_id: null, error: "rate_limit", uuid: crypto.randomUUID(),
      message: {
        id: "msg_limit", type: "message", role: "assistant", model: "<synthetic>",
        content: [{ type: "text", text: "API Error: 429 rate limit exceeded" }],
        stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 },
      },
    }
    const refused = cliRetriesItself("refused")
    // The second try's thinking went out, then its limit ran out.
    const firstTry = refused.messages.slice(0, refused.messages.findIndex(m => (m as any).message?.id === "msg_refused") + 1)
    scripts["token-max"] = [{ messages: [...firstTry, messageStart("msg_a2"), ...thinking(0, "sig-a2", "A2-THINKING"), limitRow], error: LIMIT_ERROR }]

    const sse = await events(await post(server, { headers: { ...RETRY, "x-opencode-session": "ses-cli-429" }, messages: [user("refused, then a limit")] }))

    expect(served[0]).toBe("token-max")
    const error = streamError(sse)
    expect("cyber_retry" in error).toBe(false)
    expect(error.message).not.toContain("[cyber-retry:")
    expect((await refusals(server)).refusals).toBe(0)
  })

  // [CLAUDE_CODE_DISABLE_REFUSAL_RETRY, CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK]: a versioned
  // model id's pin sets the second on every query (explicitModelPin).
  it("asks Claude Code not to retry a refusal itself only on a first attempt a CVP account could take over", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    await events(await post(server, { headers: RETRY }))
    expect(queries.map(q => [q.token, q.refusalOff])).toEqual([["token-max", ["1", "1"]], ["token-team", [undefined, "1"]]])

    queries = []
    scripts["token-max"] = [cliRetriesItself("answered")]
    await events(await post(server, { headers: { "x-opencode-session": "ses-flag-plain" }, messages: [user("no header")] }))
    expect(queries.map(q => [q.token, q.refusalOff])).toEqual([["token-max", [undefined, "1"]]])
  })

  it("leaves Claude Code's own retry switched on without a CVP account to take over", async () => {
    const server = await app([])
    scripts["token-max"] = [cliRetriesItself("answered")]
    await events(await post(server, { headers: { ...RETRY, "x-opencode-session": "ses-flag-no-cvp" }, messages: [user("no cvp account")] }))
    expect(queries.map(q => [q.token, q.refusalOff])).toEqual([["token-max", [undefined, "1"]]])
  })

  it("leaves Claude Code's own second try alone for a refusal of another category", async () => {
    const server = await app()
    scripts["token-max"] = [cliRetriesItself("answered", { type: "refusal", category: "bio" })]
    const sse = await events(await post(server, { headers: RETRY }))
    expect(JSON.stringify(sse)).toContain("WATERED-DOWN")
    expect(served).toEqual(["token-max"])
    expect((await refusals(server)).refusals).toBe(0)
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

    // Frame for frame what the same refusal is without the header, but for
    // the outcome line, and its error says the request is the reason.
    scripts["token-max"] = [thinkingRefusal()]
    const plain = await events(await post(server, { headers: { "x-opencode-session": "ses-plain" } }))
    const withoutLine = (e: (typeof sse)[number]) => e.event !== "error" ? e
      : { ...e, data: { ...e.data, error: { ...(e.data as any).error, message: (e.data as any).error.message.replace("\n\n[cyber-retry: none]", "") } } }
    expect(sse.filter(e => e.event !== "ping").map(withoutLine)).toEqual(plain.filter(e => e.event !== "ping"))
    const error = plain.find(e => e.event === "error")!.data as any
    expect(error.error.recovery).toEqual({ kind: "request", retry_at: null, reason: "safeguard_refusal" })
    expect(Object.keys(error.error).sort()).toEqual(["cyber_retry", "message", "recovery", "type"])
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

  it("ends the turn, marked, when the relay of the retry fails after the retry started", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    let thrown = false
    __setCyberRetryFrameForTests(async frame => {
      if (!thrown && frame.includes("content_block_start")) { thrown = true; throw new Error("relay broke") }
    })

    const sse = await events(await post(server, { headers: RETRY }))

    expect(served).toEqual(["token-max", "token-team"])
    const error = streamError(sse)
    expect(error.cyber_retry).toBe("failed")
    expect(error.recovery).toEqual({ kind: "request", retry_at: null, reason: "safeguard_refusal" })
    expect(error.message.endsWith(outcomeLine("failed"))).toBe(true)
    expect(sse.map(e => e.event).at(-1)).toBe("message_stop")
    expect((await refusals(server)).counts.retried_cut).toBe(1)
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

  it("keeps the client's connection alive between the refusal and the retry", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    __setCyberRetryPingMsForTests(5)
    let pinged: () => void = () => {}
    const ping = new Promise<void>(resolve => { pinged = resolve })
    // The retry starts only once the client has seen a keepalive in the gap.
    __setCyberRetryGapForTests(() => ping)
    const response = await post(server, { headers: RETRY })
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let text = ""
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      const piece = decoder.decode(chunk.value, { stream: true })
      if (piece.includes(": ping")) pinged()
      text += piece
    }
    expect(text).toContain(": ping")
    expect(finalDelta(parseSSE(text)).delta.stop_reason).toBe("end_turn")
    expect(served).toEqual(["token-max", "token-team"])
  })

  it("retries work of a loaner tier on CVP accounts outside the tier, and keeps it there", async () => {
    const server = await app()
    const observedAt = Date.now()
    const tiers = await server.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ routingLoanerTiers: { version: 1, pools: { anthropic: {
        observedAt, validUntil: observedAt + 120_000, profiles: ["max", "team", "team2"], prioritized: ["max"], unrestricted: ["max"],
      } } } }),
    }))
    expect(tiers.status).toBe(200)
    const viaTier = (tier: string, messages: unknown[]) => server.fetch(new Request("http://localhost/loaner-tiers/v1/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...SESSION, ...RETRY, "x-meridian-loaner-tier": tier },
      body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 64, stream: true, messages }),
    }))
    scripts["token-max"] = [thinkingRefusal()]

    const sse = await events(await viaTier("unrestricted", FIRST_TURN))
    expect(served).toEqual(["token-max", "token-team"])
    expect(finalDelta(sse).delta.stop_reason).toBe("end_turn")

    await events(await viaTier("prioritized", afterRetry("go on")))
    expect(served).toEqual(["token-max", "token-team", "token-team"])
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

    // Without hops=1 the attempts of one request are folded into one row.
    const rows = await (await server.fetch(new Request("http://localhost/telemetry/requests?hops=1"))).json() as TelemetryRow[]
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

describe("x-meridian-cyber-retry: what the refusal says about its retry", () => {
  type Outcome = "refused" | "failed" | "none"
  type Route = "/v1/messages" | "/v1/chat/completions" | "/v1/responses"
  const RECORDED: Record<Outcome, string> = { refused: "retried_refused", failed: "retried_failed", none: "no_cvp_candidate" }

  /** A first refusal whose retry ends as `outcome`. */
  async function arrange(outcome: Outcome): Promise<TestApp> {
    const server = await app(outcome === "none" ? [] : ["team", "team2"])
    scripts["token-max"] = [thinkingRefusal()]
    if (outcome === "refused") scripts["token-team"] = [thinkingRefusal(B_DETAILS)]
    if (outcome === "failed") __setCyberRetryGapForTests(async () => { throw new Error("the retry could not start") })
    return server
  }

  async function send(server: TestApp, route: Route, stream: boolean, headers: Record<string, string>): Promise<Response> {
    const body = route === "/v1/messages"
      ? { model: "claude-opus-5-5", max_tokens: 64, stream, messages: FIRST_TURN }
      : route === "/v1/chat/completions"
        ? { model: "claude-opus-5-5", stream, messages: FIRST_TURN }
        : { model: "claude-opus-5-5", stream, input: "triage this sample" }
    return server.fetch(new Request(`http://localhost${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...SESSION, ...headers },
      body: JSON.stringify(body),
    }))
  }

  /** The refusal's error object as the client reads it on `route`. */
  async function refusalError(response: Response, route: Route, stream: boolean): Promise<any> {
    if (!stream) {
      expect(response.ok).toBe(false)
      return ((await response.json()) as any).error
    }
    const text = await response.text()
    if (route === "/v1/messages") return streamError(parseSSE(text))
    const payloads = text.split("\n").filter(line => line.startsWith("data: ") && line !== "data: [DONE]").map(line => JSON.parse(line.slice(6)))
    if (route === "/v1/chat/completions") return payloads.find(payload => payload.error)!.error
    return payloads.find(payload => payload.response?.status === "failed")!.response.error
  }

  const cases: Array<[Outcome, Route, boolean]> = []
  for (const outcome of ["refused", "failed", "none"] as const) {
    for (const route of ["/v1/messages", "/v1/chat/completions"] as const) {
      for (const stream of [true, false]) cases.push([outcome, route, stream])
    }
    cases.push([outcome, "/v1/responses", true])
  }

  for (const [outcome, route, stream] of cases) {
    it(`says ${outcome} on ${route}${stream ? " streamed" : " without a stream"}`, async () => {
      const server = await arrange(outcome)
      const error = await refusalError(await send(server, route, stream, RETRY), route, stream)
      expect(error.cyber_retry).toBe(outcome)
      expect(error.message.endsWith(outcomeLine(outcome))).toBe(true)
      expect(error.message.split("[cyber-retry:")).toHaveLength(2)
      expect(error.message).toContain("safeguards flagged this message")
      expect((await refusals(server)).counts[RECORDED[outcome]]).toBe(1)
    })
  }

  for (const [route, stream] of [["/v1/messages", true], ["/v1/messages", false], ["/v1/chat/completions", true], ["/v1/chat/completions", false]] as const) {
    it(`says none without the message line when the request did not send the header (${route}${stream ? " streamed" : ""})`, async () => {
      const server = await app()
      scripts["token-max"] = [thinkingRefusal()]
      const error = await refusalError(await send(server, route, stream, {}), route, stream)
      expect(error.cyber_retry).toBe("none")
      expect(error.message).not.toContain("[cyber-retry:")
      expect(served).toEqual(["token-max"])
    })
  }

  it("says none with the line for a pinned request, which the retry leaves alone", async () => {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    const error = await refusalError(await send(server, "/v1/messages", true, { ...RETRY, "x-meridian-profile": "max" }), "/v1/messages", true)
    expect(error).toMatchObject({ cyber_retry: "none" })
    expect(error.message.endsWith(outcomeLine("none"))).toBe(true)
  })

  it("says nothing about a retry on a refusal of another category", async () => {
    const server = await app()
    scripts["token-max"] = [{ ...thinkingRefusal({ type: "refusal", category: "bio" }), error: REFUSAL_ERROR.replace("[cyber]", "[bio]") }]
    const error = await refusalError(await send(server, "/v1/messages", true, RETRY), "/v1/messages", true)
    expect("cyber_retry" in error).toBe(false)
    expect(error.message).not.toContain("[cyber-retry:")
  })

  describe("from the refusal row when the CLI's text names no category", () => {
    const UNMARKED_ERROR = "Claude Code returned an error result: API Error: this request was declined."
    const unmarked = (details: unknown = A_DETAILS): Script => ({ ...thinkingRefusal(details), error: UNMARKED_ERROR })
    const told = async (response: Response) => {
      expect(response.ok).toBe(false)
      return ((await response.json()) as any).error
    }

    it("says refused when the CVP account a conversation stays on refuses, without a stream", async () => {
      const server = await app()
      scripts["token-max"] = [thinkingRefusal()]
      await events(await post(server, { headers: RETRY }))
      expect(served).toEqual(["token-max", "token-team"])
      scripts["token-team"] = [unmarked(B_DETAILS)]
      const error = await told(await post(server, { headers: RETRY, stream: false, messages: afterRetry("refused on team") }))
      expect(served).toEqual(["token-max", "token-team", "token-team"])
      expect(error.cyber_retry).toBe("refused")
      expect(error.message.endsWith(outcomeLine("refused"))).toBe(true)
      expect(error.message).toContain("this request was declined")
    })

    it("says failed when the retry could not start, without a stream", async () => {
      const server = await app()
      scripts["token-max"] = [unmarked()]
      __setCyberRetryGapForTests(async () => { throw new Error("the retry could not start") })
      const error = await told(await post(server, { headers: RETRY, stream: false }))
      expect(error.cyber_retry).toBe("failed")
      expect(error.message.endsWith(outcomeLine("failed"))).toBe(true)
    })

    it("says none, with the line only for the header, when no CVP account can take it", async () => {
      const server = await app([])
      scripts["token-max"] = [unmarked(), unmarked()]
      const withHeader = await told(await post(server, { headers: RETRY, stream: false }))
      expect(withHeader.cyber_retry).toBe("none")
      expect(withHeader.message.endsWith(outcomeLine("none"))).toBe(true)
      const plain = await told(await post(server, { headers: { "x-opencode-session": "ses-plain" }, stream: false }))
      expect(plain.cyber_retry).toBe("none")
      expect(plain.message).not.toContain("[cyber-retry:")
    })
  })

  it("says failed, as without a stream, when every CVP account fails before its answer starts", async () => {
    process.env.MERIDIAN_RATE_LIMIT_BASE_DELAY_MS = "1"
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    limited.add("token-team")
    limited.add("token-team2")
    const sse = await events(await post(server, { headers: RETRY }))
    expect(finalDelta(sse).delta).toMatchObject({ stop_reason: "refusal", stop_details: A_DETAILS })
    expect(streamError(sse)).toMatchObject({ cyber_retry: "failed" })
    expect((await refusals(server)).events[0]).toMatchObject({ outcome: "retried_failed" })
  })
})

describe("x-meridian-cyber-retry: the conversation afterwards", () => {
  /** A conversation whose first turn a CVP account answered after a refusal. */
  async function retried(session = "ses-cyber"): Promise<TestApp> {
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    await events(await post(server, { headers: { ...RETRY, "x-opencode-session": session } }))
    expect(served).toEqual(["token-max", "token-team"])
    served = []
    prompts = []
    queries = []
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

  it("goes back without the header", async () => {
    const server = await retried()
    await events(await post(server, { messages: afterRetry("no header") }))
    expect(served).toEqual(["token-max"])
  })

  it("goes back for another model", async () => {
    const server = await retried()
    await events(await post(server, { headers: RETRY, model: "claude-sonnet-4-5", messages: afterRetry("other model") }))
    expect(served).toEqual(["token-max"])
  })

  it("goes back once the cache is cold", async () => {
    const server = await retried()
    setSystemTime(new Date(Date.now() + 61 * 60_000))
    await events(await post(server, { headers: RETRY, messages: afterRetry("cold") }))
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

  it("keeps the retry when the CVP account cannot take a kept turn at all", async () => {
    const server = await retried()
    setSetting("routingExcludedProfiles", ["team"])
    scripts["token-max"] = [thinkingRefusal()]

    const sse = await events(await post(server, { headers: RETRY, messages: afterRetry("team closed") }))

    expect(served).toEqual(["token-max", "token-team2"])
    expect(finalDelta(sse).delta.stop_reason).toBe("end_turn")
    const log = await refusals(server)
    expect(log.events[0]).toMatchObject({ outcome: "retried_served", profile: "max", servedBy: "team2", afterEarlierRetry: true })
  })

  it("says refused when the CVP account a conversation stays on refuses, and asks no other account", async () => {
    const server = await retried()
    scripts["token-team"] = [thinkingRefusal(B_DETAILS)]
    const sse = await events(await post(server, { headers: RETRY, messages: afterRetry("refused on team") }))
    expect(served).toEqual(["token-team"])
    expect(streamError(sse)).toMatchObject({ cyber_retry: "refused" })
    expect(streamError(sse).message.endsWith(outcomeLine("refused"))).toBe(true)
    expect((await refusals(server)).counts.not_retried_on_cvp).toBe(1)
  })

  it("records, and does not retry, the ordinary account's refusal after the CVP account failed on a kept stream", async () => {
    const server = await retried()
    scripts["token-team"] = [limitInStream()]
    scripts["token-max"] = [thinkingRefusal()]
    const sse = await events(await post(server, { headers: RETRY, messages: afterRetry("limit, then refused") }))
    expect(finalDelta(sse).delta.stop_reason).toBe("refusal")
    expect(served).toEqual(["token-team", "token-max"])
    expect(streamError(sse)).toMatchObject({ cyber_retry: "failed" })
    expect(streamError(sse).message.endsWith(outcomeLine("failed"))).toBe(true)
    const log = await refusals(server)
    expect(log.refusals).toBe(2)
    expect(log.counts.not_retried_after_cvp_failure).toBe(1)
  })

  it("records, and does not retry, the ordinary account's refusal after the CVP account failed on a kept turn without a stream", async () => {
    const server = await retried()
    limited.add("token-team")
    scripts["token-max"] = [thinkingRefusal()]
    const response = await post(server, { headers: RETRY, stream: false, messages: afterRetry("limit, then refused, no stream") })
    expect(response.ok).toBe(false)
    const error = ((await response.json()) as any).error
    expect(error.cyber_retry).toBe("failed")
    expect(error.message.endsWith(outcomeLine("failed"))).toBe(true)
    // Meridian retries a rate-limited account itself before giving up on it;
    // after that only the ordinary account is asked, once.
    expect(served.filter(token => token !== "token-team")).toEqual(["token-max"])
    expect(served.at(-1)).toBe("token-max")
    const log = await refusals(server)
    expect(log.refusals).toBe(2)
    expect(log.counts.not_retried_after_cvp_failure).toBe(1)
  })

  it("keeps a takeover cut short, with no refusal before it, an ordinary failure to retry", async () => {
    const server = await retried()
    scripts["token-team"] = [limitInStream()]
    let thrown = false
    __setCyberRetryFrameForTests(async frame => {
      if (!thrown && frame.includes("content_block_start")) { thrown = true; throw new Error("relay broke") }
    })

    const sse = await events(await post(server, { headers: RETRY, messages: afterRetry("limit, then cut") }))

    expect(served).toEqual(["token-team", "token-max"])
    const error = streamError(sse)
    expect(error).not.toHaveProperty("cyber_retry")
    expect(error.recovery).toEqual({ kind: "retry", retry_at: null, reason: "unclassified" })
    expect(error.message).not.toContain("[cyber-retry:")
  })

  it("routes as usual when the CVP account's limit runs out during a kept turn, and ends the affinity", async () => {
    const server = await retried()
    scripts["token-team"] = [limitInStream()]

    const sse = await events(await post(server, { headers: RETRY, messages: afterRetry("limit") }))

    expect(served).toEqual(["token-team", "token-max"])
    expect(sse.some(e => e.event === "error")).toBe(false)
    expect(sse.filter(e => e.event === "message_start")).toHaveLength(1)
    expect(finalDelta(sse).delta.stop_reason).toBe("end_turn")
    expect(sse.filter(e => e.event === "content_block_delta" && (e.data.delta as any).type === "text_delta").map(e => (e.data.delta as any).text).join("")).toBe(ANSWER_TEXT)
    // The failed turn did not extend the affinity: the next turn routes as usual.
    await events(await post(server, { headers: RETRY, messages: [...afterRetry("limit"), { role: "assistant", content: [{ type: "text", text: ANSWER_TEXT }] }, user("after the limit")] }))
    expect(served).toEqual(["token-team", "token-max", "token-max"])
  })

  it.each([true, false])("routes as usual when the CVP account's login is dead on a kept turn, and ends the affinity (stream=%s)", async stream => {
    const server = await retried()
    scripts["token-team"] = [{ messages: [], error: "Claude Code returned an error result: Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again" }]

    const text = await (await post(server, { headers: RETRY, stream, messages: afterRetry("dead login") })).text()

    expect(served).toEqual(["token-team", "token-max"])
    expect(text).toContain(ANSWER_TEXT)
    expect(text).not.toContain('"type":"error"')
    await (await post(server, { headers: RETRY, stream, messages: [...afterRetry("dead login"), { role: "assistant", content: [{ type: "text", text: ANSWER_TEXT }] }, user("after it")] })).text()
    expect(served).toEqual(["token-team", "token-max", "token-max"])
  })

  it("routes as usual when a kept turn without a stream fails on the CVP account", async () => {
    const server = await retried()
    limited.add("token-team")
    const response = await post(server, { headers: RETRY, stream: false, messages: afterRetry("limit, no stream") })
    expect(response.status).toBe(200)
    expect(JSON.stringify(await response.json())).toContain(ANSWER_TEXT)
    expect(served.filter(token => token !== "token-team")).toEqual(["token-max"])
    expect(served.at(-1)).toBe("token-max")
  })

  it("goes back after several turns on the CVP account without losing or repeating a step", async () => {
    const server = await retried()
    for (const turns of [2, 3]) {
      await events(await post(server, { headers: RETRY, messages: laterTurn(turns - 1, `turn ${turns}`) }))
    }
    expect(served).toEqual(["token-team", "token-team"])
    // Each kept turn continues the CVP account's own copy.
    expect(queries.every(query => query.resume !== undefined)).toBe(true)

    await events(await post(server, { messages: laterTurn(3, "back to max") }))

    expect(served).toEqual(["token-team", "token-team", "token-max"])
    // Accounts never resume each other's transcripts: the ordinary account
    // replays the whole history, every step exactly once, and none of the
    // refused attempt's thinking.
    expect(queries.at(-1)!.resume).toBeUndefined()
    const replay = prompts.at(-1)!
    const count = (needle: string) => replay.split(needle).length - 1
    expect(count("turn 2")).toBe(1)
    expect(count("turn 3")).toBe(1)
    expect(count("back to max")).toBe(1)
    expect(count(ANSWER_TEXT)).toBe(3)
    expect(replay).not.toContain("sig-a0")
    expect(replay).not.toContain("A-THINKING")
  })

  it("leaves a durable route usable after a refused turn that showed thinking", async () => {
    process.env.MERIDIAN_ROUTING = "priority"
    process.env.MERIDIAN_OPENCODE_ATTESTATION_KEY = ATTESTATION_KEY.toString("base64url")
    const server = await app()
    scripts["token-max"] = [thinkingRefusal()]
    const session = "ses-durable"

    const first = await events(await post(server, { headers: { ...trustedTurn(session, "msg_h1"), ...RETRY } }))
    expect(finalDelta(first).delta.stop_reason).toBe("end_turn")
    expect(served).toEqual(["token-max", "token-team"])

    const kept = await post(server, { headers: { ...trustedTurn(session, "msg_h2"), ...RETRY }, messages: afterRetry("signed, kept") })
    expect(kept.status).toBe(200)
    await events(kept)
    expect(served).toEqual(["token-max", "token-team", "token-team"])

    const answered = { role: "assistant", content: [{ type: "text", text: ANSWER_TEXT }] }
    const back = await post(server, { headers: trustedTurn(session, "msg_h3"), messages: [...afterRetry("signed, kept"), answered, user("signed, without the header")] })
    expect(back.status).toBe(200)
    await events(back)
    expect(served).toEqual(["token-max", "token-team", "token-team", "token-max"])
  })

  it("publishes no assignment: priority routing keeps the conversation's own account", async () => {
    process.env.MERIDIAN_ROUTING = "priority"
    const server = await retried()
    await events(await post(server, { messages: afterRetry("priority, no header") }))
    expect(served).toEqual(["token-max"])
  })
})
