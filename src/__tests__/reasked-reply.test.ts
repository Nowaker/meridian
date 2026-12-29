/**
 * A client that undoes a reply and sends the same prompt again gets a fresh
 * answer, while the mapping keeps the session that ends with the old one. When
 * that answer breaks off, the next turn holds the same prefix with the partial
 * answer where the old reply stood; resuming would go on from a reply the
 * client no longer shows. The re-ask is noted on the mapping, and that turn
 * replays instead (`replay=reasked-reply`).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import {
  assistantMessage, forwardedToolTurn, forwardThroughHook, messageStart, READ_TOOL, textBlockStart, textDelta, withMockSdkSessionId,
} from "./helpers"

type QueryInput = { prompt: unknown; options?: { resume?: string; resumeSessionAt?: string } }
let captured: QueryInput[] = []
/** Per-query SDK scripts, consumed one per query; a `{ type: "explode" }` entry breaks the stream there. */
let scripts: object[][] = []
installSdkMock(() => ({
  query: (input: QueryInput) => {
    captured.push(input)
    const script = scripts.shift() ?? [assistantMessage([{ type: "text", text: `reply ${captured.length - 1}` }])]
    return (async function* () {
      for (const message of script) {
        if ((message as { type?: string }).type === "explode") throw new Error("upstream exploded")
        yield withMockSdkSessionId(message as any, input.options)
        forwardThroughHook(message, input.options as any)
      }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: { tool: () => {}, registerTool: () => ({}) } }),
  tool: () => ({}),
}), "reasked-reply.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_context: unknown, fn: () => unknown) => fn() }))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { getSessionStoreDir, lookupSharedSession, setSessionStoreDir } = await import("../proxy/sessionStore")
const { asksForLastReply, computeLineageHash, computeMessageBlockHashes, computeMessageHashes } = await import("../proxy/session/lineage")
type SessionState = import("../proxy/session/lineage").SessionState

type Message = { role: string; content: unknown }
type App = { fetch: (request: Request) => Response | Promise<Response> }
const FIRST: Message = { role: "user", content: "HEAD_MARKER start" }
const ANSWER: Message = { role: "assistant", content: "reply 0" }
const NEXT: Message = { role: "user", content: "and then?" }
const AFTER: Message = { role: "user", content: "go on from there" }
const second = [FIRST, ANSWER, NEXT]
const partial = [...second, { role: "assistant", content: "a different ans" }, AFTER]
const started = [messageStart("msg_again"), textBlockStart(0), textDelta(0, "a different ans")]

describe("a reply the client asked for again", () => {
  let logSpy: ReturnType<typeof spyOn>
  let app: App
  let key: string
  let previousStore: string
  let store: string
  beforeEach(async () => {
    captured = []
    scripts = []
    previousStore = getSessionStoreDir()
    store = mkdtempSync(join(tmpdir(), "meridian-reasked-test-"))
    setSessionStoreDir(store)
    await clearSessionCache()
    logSpy?.mockRestore()
    logSpy = spyOn(console, "error")
    app = createProxyServer({ port: 0, host: "127.0.0.1" }).app
    key = `reasked-${crypto.randomUUID()}`
  })
  afterEach(async () => {
    logSpy?.mockRestore()
    await clearSessionCache()
    setSessionStoreDir(previousStore)
    rmSync(store, { recursive: true, force: true })
  })

  const requestLines = (): string[] => logSpy.mock.calls.map((call: unknown[]) => String(call[0]))
    .filter((line: string) => line.includes("[PROXY]") && line.includes("adapter=") && line.includes("msgCount="))
  const request = (target: App, messages: Message[], options: { stream?: boolean; tools?: unknown[] } = {}) =>
    target.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-opencode-session": key },
      body: JSON.stringify({ model: "claude-sonnet-4-5-20250929", stream: options.stream ?? false, max_tokens: 64, messages, ...(options.tools ? { tools: options.tools } : {}) }),
    }))
  const post = async (target: App, messages: Message[], options: { tools?: unknown[] } = {}) => {
    const response = await request(target, messages, options)
    expect(response.status).toBe(200)
    await response.json()
    return captured.at(-1)!
  }
  /** Ask for `messages` again; the new answer breaks off after its start reached the client. */
  const breakOff = async (messages: Message[], options: { tools?: unknown[] } = {}) => {
    scripts = [[...started, { type: "explode" }]]
    expect(await (await request(app, messages, { stream: true, ...options })).text()).toContain("a different ans")
  }
  /** The next turn runs on what the client shows, not on the session that ends with `reply 1`; the one after resumes. */
  const expectReplay = async (target: App, messages = partial) => {
    const turn = await post(target, messages)
    expect(turn.options?.resume).toBeUndefined()
    const sent = JSON.stringify(turn.prompt)
    expect(sent).toContain("HEAD_MARKER")
    expect(sent).toContain("a different ans")
    expect(sent).not.toContain("reply 1")
    expect(requestLines().at(-1)).toContain("replay=reasked-reply")
    const replayedSession = lookupSharedSession(key)?.claudeSessionId
    const reply = `reply ${captured.length - 1}`
    const next = await post(target, [...messages, { role: "assistant", content: reply }, NEXT])
    expect(next.options?.resume).toBe(replayedSession)
    expect(JSON.stringify(next.prompt)).not.toContain("HEAD_MARKER")
    expect(requestLines().at(-1)).not.toContain("replay=")
  }

  describe("a text reply", () => {
    beforeEach(async () => {
      await post(app, [FIRST])
      await post(app, second)
    })

    it("replays the turn after a new answer that broke off, and resumes from there", async () => {
      await breakOff(second)
      expect(lookupSharedSession(key)?.lastReplyReasked).toBe(true)
      await expectReplay(app)
    })

    it("replays on another server over the same store, as after a restart", async () => {
      await breakOff(second)
      await expectReplay(createProxyServer({ port: 0, host: "127.0.0.1" }).app)
    })

    it("resumes the new reply when that turn completed, and the note is gone", async () => {
      await post(app, second)
      expect(lookupSharedSession(key)?.lastReplyReasked).toBeUndefined()
      const published = lookupSharedSession(key)?.claudeSessionId
      const turn = await post(app, [...second, { role: "assistant", content: `reply ${captured.length - 1}` }, AFTER])
      expect(turn.options?.resume).toBe(published)
      expect(JSON.stringify(turn.prompt)).not.toContain("HEAD_MARKER")
    })
  })

  it("leaves a conversation without an undo alone, the same prompt as a new message included", async () => {
    const history: Message[] = [FIRST]
    for (let index = 0; index < 4; index++) {
      await post(app, history)
      expect(lookupSharedSession(key)?.lastReplyReasked).toBeUndefined()
      history.push({ role: "assistant", content: `reply ${index}` }, NEXT)
    }
    for (const [index, query] of captured.entries()) if (index > 0) expect(query.options?.resume).toBeDefined()
    expect(requestLines().every(line => !line.includes("replay="))).toBe(true)
  })

  it("resumes a tool call asked for again when the client shows that very call", async () => {
    const tools = { tools: [READ_TOOL] }
    const call = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: { path: "t1" } }] }
    await post(app, [FIRST], tools)
    scripts = [forwardedToolTurn("t1", "read", { path: "t1" })]
    await post(app, second, tools)
    expect(lookupSharedSession(key)?.passthroughToolCallIds).toEqual(["t1"])
    const session = lookupSharedSession(key)?.claudeSessionId
    await breakOff(second, tools)
    const turn = await post(app, [...second, call, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "42 lines" }] }], tools)
    expect(turn.options?.resume).toBe(session)
    expect(requestLines().at(-1)).not.toContain("replay=reasked-reply")
  })

  it("replays when the client shows text in place of a tool call it asked for again", async () => {
    const tools = { tools: [READ_TOOL] }
    await post(app, [FIRST], tools)
    scripts = [forwardedToolTurn("t1", "read", { path: "t1" })]
    await post(app, second, tools)
    await breakOff(second, tools)
    const turn = await post(app, partial, tools)
    expect(turn.options?.resume).toBeUndefined()
    expect(JSON.stringify(turn.prompt)).toContain("a different ans")
  })
})

describe("asksForLastReply", () => {
  const text = (value: string) => ({ type: "text", text: value })
  const asked: Message[] = [
    { role: "user", content: [text("HEAD_MARKER start")] }, { role: "assistant", content: [text("reply 0")] },
    { role: "user", content: [text("one")] }, { role: "user", content: [text("two")] },
  ]
  const sessionFor = (messages: Message[], overrides: Partial<SessionState> = {}): SessionState => ({
    claudeSessionId: "sdk-source", lastAccess: Date.now(), messageCount: messages.length,
    lineageHash: computeLineageHash(messages as any), messageHashes: computeMessageHashes(messages as any),
    messageBlockHashes: computeMessageBlockHashes(messages as any), ...overrides,
  })
  const session = sessionFor(asked)

  it("recognizes the same messages again, also regrouped into one user message", () => {
    expect(asksForLastReply(session, asked as any)).toBe(true)
    expect(asksForLastReply(session, [...asked.slice(0, 2), { role: "user", content: [text("one"), text("two")] }] as any)).toBe(true)
  })

  it("takes neither a later turn nor another last message for one", () => {
    expect(asksForLastReply(session, [...asked, { role: "assistant", content: [text("reply 1")] }, { role: "user", content: [text("two")] }] as any)).toBe(false)
    expect(asksForLastReply(session, [...asked.slice(0, 3), { role: "user", content: [text("three")] }] as any)).toBe(false)
  })

  it("compares by length for a session that kept no block hashes", () => {
    const legacy = sessionFor(asked, { messageBlockHashes: undefined })
    expect(asksForLastReply(legacy, asked as any)).toBe(true)
    expect(asksForLastReply(legacy, [...asked, { role: "assistant", content: [text("reply 1")] }, { role: "user", content: [text("two")] }] as any)).toBe(false)
  })
})
