/**
 * A conversation that returns to its Claude session after turns on another
 * provider (OpenCode's automatic switch to ChatGPT and back) carries assistant
 * steps that session never produced. A resume sends only the user side of the
 * new messages, so those steps would vanish; the history replays instead.
 */
import { beforeEach, describe, expect, it } from "bun:test"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { assistantMessage, messageStart, textBlockStart, textDelta, blockStop, messageDelta, messageStop, withMockSdkSessionId } from "./helpers"

type QueryInput = { prompt: unknown; options?: { resume?: string } }
let captured: QueryInput[] = []
installSdkMock(() => ({
  query: (input: QueryInput) => {
    captured.push(input)
    return (async function* () {
      for (const message of [messageStart(), textBlockStart(0), textDelta(0, "ok"), blockStop(0), messageDelta(), messageStop(), assistantMessage([{ type: "text", text: "ok" }])]) {
        yield withMockSdkSessionId(message, input.options)
      }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "lineage-foreign-steps.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_context: unknown, fn: () => unknown) => fn() }))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { storeSession } = await import("../proxy/session/cache")
const { computeLineageHash, computeMessageHashes, computeMessageBlockHashes, formatDivergence, ownTurnLineage, verifyLineage } = await import("../proxy/session/lineage")
type LineageResult = import("../proxy/session/lineage").LineageResult
type SessionState = import("../proxy/session/lineage").SessionState

type Message = { role: string; content: unknown }
const text = (value: string) => ({ type: "text", text: value })
const call = (id: string) => ({ type: "tool_use", id, name: "read", input: { path: id } })
const result = (id: string) => ({ type: "tool_result", tool_use_id: id, content: "contents" })
const user = (value: string): Message => ({ role: "user", content: [text(value)] })
const assistant = (...blocks: object[]): Message => ({ role: "assistant", content: blocks })
const results = (...ids: string[]): Message => ({ role: "user", content: ids.map(result) })

const stored = [user("HEAD_MARKER start"), assistant(text("on it")), user("go on")]
const sessionFor = (messages: Message[]): SessionState => ({
  claudeSessionId: "sdk-source", lastAccess: Date.now(), messageCount: messages.length,
  lineageHash: computeLineageHash(messages as any), messageHashes: computeMessageHashes(messages as any),
  messageBlockHashes: computeMessageBlockHashes(messages as any),
})
const verdict = (incoming: Message[]) => ownTurnLineage(verifyLineage(sessionFor(stored), incoming as any), incoming)
const foreign = { type: "diverged", reason: "foreign-steps" }

describe("ownTurnLineage", () => {
  it.each([
    ["a text reply", [assistant(text("done"))]],
    ["a reply calling a tool", [assistant(call("t1"))]],
    ["a reply with text and calls", [assistant(text("reading"), call("t1"), call("t2"))]],
    ["the tool loop Meridian settles at its checkpoint", [assistant(call("t1"), call("t2")), results("t1", "t2")]],
    ["a reply the client stopped part-way", [assistant(text("half a sen"))]],
    ["one reply the client split into several messages", [assistant(text("first")), assistant(call("t1")), assistant(text("last"))]],
    ["a system note after the reply", [assistant(text("done")), { role: "system", content: "date changed" }]],
  ] as const)("keeps resuming over the session's own last reply: %s", (_name, reply) => {
    const incoming = [...stored, ...reply, user("NEXT")]
    expect(verdict(incoming)).toMatchObject({ type: "continuation", resumeFrom: stored.length })
  })

  it.each([
    ["another provider's reply after a later user turn", [assistant(text("done")), user("more"), assistant(text("GPT_STEP"))]],
    ["another provider's tool loop", [assistant(text("done")), user("more"), assistant(call("g1")), results("g1")]],
    ["a step after a system note", [assistant(text("done")), { role: "system", content: "note" }, assistant(text("GPT_STEP"))]],
    ["steps without the session's own reply", [user("more"), assistant(text("GPT_STEP"))]],
  ] as const)("replays %s", (_name, steps) => {
    const result = verdict([...stored, ...steps, user("NEXT")])
    expect(result).toEqual(foreign as LineageResult)
    expect(formatDivergence(result)).toBe("foreign-steps")
  })

  it("judges a compaction's new messages the same way, after its preserved suffix", () => {
    const session = sessionFor(stored)
    const compaction: LineageResult = { type: "compaction", session, resumeFrom: 3, suffixOverlap: 2 }
    const summary = [user("summary"), assistant(text("noted")), user("go on")]

    expect(ownTurnLineage(compaction, [...summary, assistant(text("done")), user("NEXT")])).toBe(compaction)
    expect(ownTurnLineage(compaction, [...summary, assistant(text("done")), user("more"), assistant(text("GPT")), user("NEXT")]))
      .toEqual(foreign as LineageResult)
  })

  it("reads a delta that opens inside the stored last user message from the reply after it", () => {
    const session = sessionFor(stored)
    const appended: LineageResult = { type: "continuation", session, resumeFrom: 2, resumeContentFrom: 1 }

    expect(ownTurnLineage(appended, [...stored, assistant(text("done")), user("NEXT")])).toBe(appended)
    expect(ownTurnLineage(appended, [...stored, assistant(text("done")), user("more"), assistant(text("GPT"))])).toEqual(foreign as LineageResult)
  })

  it("keeps a regrouped verdict, whose indices are already incoming positions", () => {
    const session = sessionFor(stored)
    const regrouped: LineageResult = { type: "continuation", session, resumeFrom: 2, regrouped: { runs: 1, storedMessages: 3, incomingMessages: 2 } }

    expect(ownTurnLineage(regrouped, [stored[0]!, stored[1]!, assistant(text("done")), user("NEXT")])).toBe(regrouped)
  })

  it("leaves undo and divergence alone", () => {
    const session = sessionFor(stored)
    const undo: LineageResult = { type: "undo", session, prefixOverlap: 2, rollbackUuid: "u" }
    const diverged: LineageResult = { type: "diverged", reason: "not-found" }
    const messages = [...stored, assistant(text("a")), user("b"), assistant(text("c"))]

    expect([ownTurnLineage(undo, messages), ownTurnLineage(diverged, messages)]).toEqual([undo, diverged])
  })
})

describe("a conversation returning to Claude over HTTP (opencode adapter)", () => {
  beforeEach(async () => { captured = []; await clearSessionCache() })

  const send = async (key: string, messages: Message[], stream: boolean) => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1", silent: true })
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-opencode-session": key },
      body: JSON.stringify({ model: "haiku", stream, max_tokens: 64, messages }),
    }))
    expect(response.status).toBe(200)
    if (stream) expect(await response.text()).not.toContain("event: error")
    expect(captured).toHaveLength(1)
    return { resume: captured[0]!.options?.resume, prompt: JSON.stringify(captured[0]!.prompt) }
  }

  for (const stream of [false, true]) {
    it(`replays the steps another provider took instead of dropping them (stream=${stream})`, async () => {
      const key = `foreign-${crypto.randomUUID()}`
      await storeSession(key, stored as any, "sdk-source", undefined, [null, "uuid-1", null, "uuid-reply"])
      const messages = [...stored, assistant(text("CLAUDE_REPLY")), user("switch"), assistant(text("GPT_STEP"), call("g1")), results("g1"),
        assistant(text("GPT_DONE")), user("NEXT_MARKER")]

      const turn = await send(key, messages, stream)

      expect(turn.resume).toBeUndefined()
      expect(turn.prompt).toContain("GPT_STEP")
      expect(turn.prompt).toContain("GPT_DONE")
      expect(turn.prompt).toContain("HEAD_MARKER")
    })

    it(`still resumes over the session's own reply split into several messages (stream=${stream})`, async () => {
      const key = `own-${crypto.randomUUID()}`
      await storeSession(key, stored as any, "sdk-source", undefined, [null, "uuid-1", null, "uuid-reply"])
      const messages = [...stored, assistant(text("CLAUDE_REPLY")), assistant(text("MORE_OF_IT")), user("NEXT_MARKER")]

      const turn = await send(key, messages, stream)

      expect(turn.resume).toBe("sdk-source")
      expect(turn.prompt).toContain("NEXT_MARKER")
      expect(turn.prompt).not.toContain("HEAD_MARKER")
    })
  }
})
