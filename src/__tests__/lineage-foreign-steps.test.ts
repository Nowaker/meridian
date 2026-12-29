/**
 * A conversation that returns to its Claude session after turns elsewhere
 * (OpenCode's automatic switch to ChatGPT and back, another Claude account, a
 * partial answer no interrupted-turn claim covers) carries assistant steps
 * that session never produced. A resume sends only the user side of the new
 * messages, so those steps would vanish; the history replays instead
 * (`replay=foreign-steps`).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { assistantMessage, forwardedToolTurn, forwardThroughHook, READ_TOOL, withMockSdkSessionId } from "./helpers"

type QueryInput = { prompt: unknown; options?: { resume?: string; mcpServers?: Record<string, unknown> } }
let captured: QueryInput[] = []
/** When set, the query with this index reports `started` and waits for `release` before it answers. */
let hold: { index: number; started: () => void; release: Promise<void> } | undefined
/** Per-query SDK scripts, consumed one per query; empty answers with text. */
let scripts: object[][] = []
installSdkMock(() => ({
  query: (input: QueryInput) => {
    const index = captured.push(input) - 1
    const held = hold?.index === index ? hold : undefined
    held?.started()
    const script = scripts.shift() ?? [assistantMessage([{ type: "text", text: "ok" }])]
    return (async function* () {
      if (held) await held.release
      for (const message of script) {
        yield withMockSdkSessionId(message as any, input.options)
        forwardThroughHook(message, input.options as any)
      }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: { tool: () => {}, registerTool: () => ({}) } }),
  tool: () => ({}),
}), "lineage-foreign-steps.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_context: unknown, fn: () => unknown) => fn() }))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { storeSession } = await import("../proxy/session/cache")
const { lookupSharedSession, setSessionStoreDir } = await import("../proxy/sessionStore")
const { computeLineageHash, computeMessageHashes, computeMessageBlockHashes, hasForeignSteps, verifyLineage } = await import("../proxy/session/lineage")
type LineageResult = import("../proxy/session/lineage").LineageResult
type SessionState = import("../proxy/session/lineage").SessionState

type Message = { role: string; content: unknown }
const text = (value: string) => ({ type: "text", text: value })
const call = (id: string) => ({ type: "tool_use", id, name: "read", input: { path: id } })
const result = (id: string) => ({ type: "tool_result", tool_use_id: id, content: "contents" })
const user = (value: string): Message => ({ role: "user", content: [text(value)] })
const assistant = (...blocks: object[]): Message => ({ role: "assistant", content: blocks })
const results = (...ids: string[]): Message => ({ role: "user", content: ids.map(result) })
const note = (value: string): Message => ({ role: "system", content: value })

const stored = [user("HEAD_MARKER start"), assistant(text("on it")), user("go on")]
const sessionFor = (messages: Message[], overrides: Partial<SessionState> = {}): SessionState => ({
  claudeSessionId: "sdk-source", lastAccess: Date.now(), messageCount: messages.length,
  lineageHash: computeLineageHash(messages as any), messageHashes: computeMessageHashes(messages as any),
  messageBlockHashes: computeMessageBlockHashes(messages as any), ...overrides,
})
const foreign = (incoming: Message[], session = sessionFor(stored), checkCalls = false) =>
  hasForeignSteps(verifyLineage(session, incoming as any), incoming, checkCalls)

describe("hasForeignSteps", () => {
  it.each([
    ["a text reply", [assistant(text("done"))]],
    ["a reply calling a tool", [assistant(call("t1"))]],
    ["a reply with text and calls", [assistant(text("reading"), call("t1"), call("t2"))]],
    ["a reply the client stopped part-way", [assistant(text("half a sen"))]],
    ["one reply the client split into several messages", [assistant(text("first")), assistant(call("t1")), assistant(text("last"))]],
    ["a system note after the reply", [assistant(text("done")), note("date changed")]],
  ] as const)("finds none in the session's own last reply: %s", (_name, reply) => {
    expect(foreign([...stored, ...reply, user("NEXT")])).toBe(false)
  })

  it.each([
    ["another provider's reply after a later user turn", [assistant(text("done")), user("more"), assistant(text("GPT_STEP"))]],
    ["another provider's tool loop", [assistant(text("done")), user("more"), assistant(call("g1")), results("g1")]],
    ["a step after a system note", [assistant(text("done")), note("note"), assistant(text("GPT_STEP"))]],
    ["steps without the session's own reply", [user("more"), assistant(text("GPT_STEP"))]],
    // Rare, and accepted: a note or queued message the client puts before the
    // session's reply makes that reply look like a step after it.
    ["a note placed before the session's reply", [note("queued"), assistant(text("done"))]],
  ] as const)("finds %s", (_name, steps) => {
    expect(foreign([...stored, ...steps, user("NEXT")])).toBe(true)
  })

  it("checks the reply's calls against the session's pending ones, when asked to", () => {
    const pending = sessionFor(stored, { passthroughToolCallIds: ["t1", "t2"] })
    const echo = [...stored, assistant(text("reading"), call("t1")), assistant(call("t2")), results("t1", "t2")]
    const other = [...stored, assistant(call("g1")), results("g1")]

    expect(foreign(echo, pending, true)).toBe(false)
    expect(foreign(other, pending, true)).toBe(true)
    expect(foreign(other, sessionFor(stored), true)).toBe(true)
    expect(foreign([...stored, assistant(text("done")), user("NEXT")], sessionFor(stored), true)).toBe(false)
    expect(foreign(other, sessionFor(stored), false)).toBe(false)
  })

  it("judges a compaction's new messages the same way, after its preserved suffix", () => {
    const compaction: LineageResult = { type: "compaction", session: sessionFor(stored), resumeFrom: 3, suffixOverlap: 2 }
    const summary = [user("summary"), assistant(text("noted")), user("go on")]

    expect(hasForeignSteps(compaction, [...summary, assistant(text("done")), user("NEXT")], false)).toBe(false)
    expect(hasForeignSteps(compaction, [...summary, assistant(text("done")), user("more"), assistant(text("GPT")), user("NEXT")], false)).toBe(true)
  })

  it("reads a delta that opens inside the stored last user message from the reply after it", () => {
    const appended: LineageResult = { type: "continuation", session: sessionFor(stored), resumeFrom: 2, resumeContentFrom: 1 }

    expect(hasForeignSteps(appended, [...stored, assistant(text("done")), user("NEXT")], false)).toBe(false)
    expect(hasForeignSteps(appended, [...stored, assistant(text("done")), user("more"), assistant(text("GPT"))], false)).toBe(true)
  })

  it("does not take a later copy of the stored tail for a compaction", () => {
    // An early message changed, and the last two stored messages come again
    // later: anchoring on that copy would skip every step before it.
    const history = [user("u1"), assistant(text("a1")), user("u2"), assistant(text("a2")), user("again"), assistant(text("same"))]
    const incoming = [user("u1 EDITED"), ...history.slice(1), user("u3"), assistant(text("GPT_STEP")), user("again"), assistant(text("same")), user("NEXT")]

    // Logs and the onSession hook report how much of the history still matched.
    expect(verifyLineage(sessionFor(history), incoming as any)).toMatchObject({ type: "diverged", reason: "modified-history", prefixOverlap: 0 })
    const laterEdit = [...history.slice(0, 2), user("u2 EDITED"), ...history.slice(3), user("u3"), assistant(text("GPT_STEP")), user("again"), assistant(text("same")), user("NEXT")]
    expect(verifyLineage(sessionFor(history), laterEdit as any)).toMatchObject({ type: "diverged", reason: "modified-history", prefixOverlap: 2 })
  })

  it("finds none for undo or divergence", () => {
    const messages = [...stored, assistant(text("a")), user("b"), assistant(text("c"))]
    const undo: LineageResult = { type: "undo", session: sessionFor(stored), prefixOverlap: 2, rollbackUuid: "u" }

    expect([hasForeignSteps(undo, messages, false), hasForeignSteps({ type: "diverged", reason: "not-found" }, messages, false)]).toEqual([false, false])
  })
})

describe("a conversation returning to Claude over HTTP (opencode adapter)", () => {
  let logSpy: ReturnType<typeof spyOn>
  let app: { fetch: (request: Request) => Response | Promise<Response> }
  beforeEach(async () => {
    captured = []
    scripts = []
    hold = undefined
    await clearSessionCache()
    logSpy?.mockRestore()
    logSpy = spyOn(console, "error")
    app = createProxyServer({ port: 0, host: "127.0.0.1" }).app
  })

  const requestLines = (): string[] => logSpy.mock.calls.map((call: unknown[]) => String(call[0]))
    .filter((line: string) => line.includes("[PROXY]") && line.includes("adapter=") && line.includes("msgCount="))
  const request = (key: string, messages: Message[], options: { stream?: boolean; tools?: unknown[] } = {}) => {
    return app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-opencode-session": key },
      body: JSON.stringify({ model: "claude-sonnet-4-5-20250929", stream: options.stream ?? false, max_tokens: 64, messages, ...(options.tools ? { tools: options.tools } : {}) }),
    }))
  }
  const send = async (key: string, messages: Message[], options: { stream?: boolean; tools?: unknown[] } = {}) => {
    const response = await request(key, messages, options)
    expect(response.status).toBe(200)
    if (options.stream) expect(await response.text()).not.toContain("event: error")
    else await response.json()
    const query = captured.at(-1)!
    return { resume: query.options?.resume, options: query.options, prompt: JSON.stringify(query.prompt) }
  }
  const storeKey = async (prefix: string) => {
    const key = `${prefix}-${crypto.randomUUID()}`
    await storeSession(key, stored as any, "sdk-source", undefined, [null, "uuid-1", null, "uuid-reply"])
    return key
  }

  for (const stream of [false, true]) {
    it(`replays the steps another provider took instead of dropping them (stream=${stream})`, async () => {
      const key = await storeKey("foreign")
      const messages = [...stored, assistant(text("CLAUDE_REPLY")), user("switch"), assistant(text("GPT_STEP")), user("go"),
        assistant(text("GPT_DONE")), user("NEXT_MARKER")]

      const turn = await send(key, messages, { stream })

      expect(turn.resume).toBeUndefined()
      expect(turn.prompt).toContain("GPT_STEP")
      expect(turn.prompt).toContain("GPT_DONE")
      expect(turn.prompt).toContain("HEAD_MARKER")
      expect(requestLines().at(-1)).toContain("replay=foreign-steps")
    })

    it(`still resumes over the session's own reply split into several messages (stream=${stream})`, async () => {
      const key = await storeKey("own")
      const messages = [...stored, assistant(text("CLAUDE_REPLY")), assistant(text("MORE_OF_IT")), user("NEXT_MARKER")]

      const turn = await send(key, messages, { stream })

      expect(turn.resume).toBe("sdk-source")
      expect(turn.prompt).toContain("NEXT_MARKER")
      expect(turn.prompt).not.toContain("HEAD_MARKER")
    })
  }

  it("publishes a streamed turn whose calls reached the client only after the stream with those calls pending", async () => {
    // Calls captured but never streamed are sent to the client at the end of
    // the stream. The session holds exactly those pending, so the next turn
    // resumes at the call instead of replaying.
    const key = `captured-only-${crypto.randomUUID()}`
    scripts = [forwardedToolTurn("s1", "read", { path: "s1" })]
    const response = await request(key, [user("HEAD_MARKER start")], { stream: true, tools: [READ_TOOL] })

    expect(response.status).toBe(200)
    expect(await response.text()).toContain('"tool_use"')
    expect(lookupSharedSession(key)?.passthroughToolCallIds).toEqual(["s1"])
  })

  it("resumes the turn after a foreign-steps replay", async () => {
    const key = await storeKey("after-replay")
    const replayed = [...stored, assistant(text("CLAUDE_REPLY")), user("switch"), assistant(text("GPT_STEP")), user("NEXT_MARKER")]
    expect((await send(key, replayed)).resume).toBeUndefined()

    const next = await send(key, [...replayed, assistant(text("ok")), user("AFTER_MARKER")])

    expect(next.resume).toBeDefined()
    expect(next.prompt).toContain("AFTER_MARKER")
    expect(next.prompt).not.toContain("GPT_STEP")
  })

  it("replays a tool call in its reply's place that the session never had pending", async () => {
    // Claude's text reply was undone, ChatGPT answered with a call, and
    // Claude takes over after its result.
    const key = await storeKey("foreign-call")
    const messages = [...stored, assistant(text("GPT_CALLS"), call("g1")), results("g1"), user("NEXT_MARKER")]

    const turn = await send(key, messages, { tools: [READ_TOOL] })

    expect(turn.resume).toBeUndefined()
    expect(turn.prompt).toContain("GPT_CALLS")
    expect(requestLines().at(-1)).toContain("replay=foreign-steps")
  })

  it("keeps the session's tools when it replays a turn whose client sent none", async () => {
    const key = `tools-${crypto.randomUUID()}`
    const first = [user("HEAD_MARKER start")]
    await send(key, first, { tools: [READ_TOOL] })
    expect(captured[0]!.options?.mcpServers).toBeDefined()

    const turn = await send(key, [...first, assistant(text("ok")), user("switch"), assistant(text("GPT_STEP")), user("NEXT_MARKER")], { tools: [] })

    expect(turn.resume).toBeUndefined()
    expect(turn.prompt).toContain("GPT_STEP")
    expect(turn.options?.mcpServers).toBeDefined()
  })

  it("replays, without a conflict, a turn that waited behind the one it continues", async () => {
    // A Claude turn hangs, ChatGPT answers, and the next Claude message waits
    // for the hung turn, which then publishes. That message continues what was
    // published, with ChatGPT's steps after it.
    const key = `waiting-${crypto.randomUUID()}`
    const first = [user("HEAD_MARKER start")]
    await send(key, first)
    const hung = [...first, assistant(text("ok")), user("second")]
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    hold = { index: 1, started: started.resolve, release: release.promise }
    try {
      const running = request(key, hung)
      await started.promise
      const waiting = request(key, [...hung, assistant(text("ok")), user("switch"), assistant(text("GPT_STEP")), user("NEXT_MARKER")])
      release.resolve()
      expect((await running).status).toBe(200)
      const response = await waiting
      expect(response.status).toBe(200)
      await response.json()
    } finally {
      release.resolve()
      hold = undefined
    }

    expect(captured).toHaveLength(3)
    expect(captured[2]!.options?.resume).toBeUndefined()
    expect(JSON.stringify(captured[2]!.prompt)).toContain("GPT_STEP")
  })
})

describe("a conversation moving between two Meridians with their own stores", () => {
  // Live on 2026-12-23: a proxy in front sent one conversation to the mini's
  // Meridian, then to m4max's for five steps, then back to the mini's, whose
  // older copy resumed and skipped those steps.
  const stores = { a: mkdtempSync(join(tmpdir(), "meridian-store-a-")), b: mkdtempSync(join(tmpdir(), "meridian-store-b-")) }
  const empty = mkdtempSync(join(tmpdir(), "meridian-store-none-"))
  let apps: Record<"a" | "b", { fetch: (request: Request) => Response | Promise<Response> }>
  let current: "a" | "b" | undefined
  let logSpy: ReturnType<typeof spyOn>

  /** The other Meridian takes the request: its own store and nothing of this one's memory. */
  const switchTo = async (meridian: "a" | "b") => {
    if (current === meridian) return
    setSessionStoreDir(empty)
    await clearSessionCache()
    setSessionStoreDir(stores[meridian])
    current = meridian
  }
  const turn = async (meridian: "a" | "b", messages: Message[]) => {
    await switchTo(meridian)
    const response = await apps[meridian].fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-opencode-session": "two-stores" },
      body: JSON.stringify({ model: "claude-sonnet-4-5-20250929", stream: false, max_tokens: 64, messages, tools: [READ_TOOL] }),
    }))
    expect(response.status).toBe(200)
    await response.json()
    const line = logSpy.mock.calls.map((call: unknown[]) => String(call[0]))
      .filter((entry: string) => entry.includes("[PROXY]") && entry.includes("msgCount=")).at(-1)!
    return { resume: captured.at(-1)!.options?.resume, prompt: JSON.stringify(captured.at(-1)!.prompt), line }
  }

  beforeEach(() => {
    captured = []
    scripts = []
    current = undefined
    logSpy = spyOn(console, "error")
    apps = { a: createProxyServer({ port: 0, host: "127.0.0.1" }).app, b: createProxyServer({ port: 0, host: "127.0.0.1" }).app }
  })
  afterEach(async () => {
    logSpy.mockRestore()
    setSessionStoreDir(empty)
    await clearSessionCache()
    setSessionStoreDir(null)
  })

  it("replays on the way back to either one, whose copy is behind the conversation", async () => {
    const history: Message[] = [user("HEAD_MARKER start")]
    await turn("a", history)
    history.push(assistant(text("A_REPLY_1")), user("second"))
    expect((await turn("a", history)).resume).toBeDefined()

    // B serves the next request and several tool steps.
    history.push(assistant(text("A_REPLY_2")), user("third"))
    scripts = [forwardedToolTurn("b1", "read", { path: "b1" }, "B_CALLS_1"), forwardedToolTurn("b2", "read", { path: "b2" })]
    await turn("b", history)
    history.push(assistant(text("B_CALLS_1"), call("b1")), results("b1"))
    expect((await turn("b", history)).resume).toBeDefined()
    history.push(assistant(call("b2")), results("b2"))
    expect((await turn("b", history)).resume).toBeDefined()

    // Back to A, whose copy ends before B's steps.
    history.push(assistant(text("B_ANSWER")), user("fourth"))
    const backToA = await turn("a", history)
    expect(backToA.resume).toBeUndefined()
    expect(backToA.line).toContain("replay=foreign-steps")
    for (const step of ["B_CALLS_1", "b2", "B_ANSWER", "HEAD_MARKER"]) expect(backToA.prompt).toContain(step)

    // And back to B, whose copy now ends before A's answer.
    history.push(assistant(text("A_ANSWER")), user("fifth"))
    const backToB = await turn("b", history)
    expect(backToB.resume).toBeUndefined()
    expect(backToB.line).toContain("replay=foreign-steps")
    expect(backToB.prompt).toContain("A_ANSWER")
  })
})
