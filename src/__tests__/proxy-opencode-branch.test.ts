/**
 * An OpenCode subsession that branches off its parent's conversation
 * (`x-meridian-branch-from`). OpenCode keys a conversation by its session id,
 * so a child holding the parent's own history was unknown and replayed as
 * text, writing the whole history to the prompt cache again. It now resumes
 * the parent's SDK session as a fork: `once` answers one prompt and publishes
 * nothing, `continue` publishes under the child's key and is an ordinary
 * conversation from then on. The parent's mapping is never written.
 */

import { describe, it, expect, beforeEach, afterEach, spyOn, setSystemTime } from "bun:test"
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { assistantMessage, messageDelta, messageStart, messageStop, resolveMockSdkSessionId, textBlockStart, textDelta, blockStop } from "./helpers"
import { evictSharedSession, lookupSharedSessionResult, setSessionStoreDir } from "../proxy/sessionStore"
import { readSessionGcSnapshot } from "../proxy/sessionLifecycle"

type ScriptBlock = { type?: string; id?: string; name?: string; input?: unknown }
type ScriptMessage = { type?: string; message?: { content?: unknown } }
type Query = {
  resume?: string; fork: boolean; resumeAt?: string; target?: string; model?: string; cwd?: string
  prompt?: unknown; tools: unknown; env?: Record<string, string | undefined>
}

/** Per-query SDK scripts, consumed one per `query()`; empty answers `reply <n>`. */
let scripts: object[][] = []
const queries: Query[] = []
/** The SDK UUID of the default reply each query gave. */
const replyUuids: string[] = []
/** The queries with these indices report `started` and wait for `release`. */
const holds = new Map<number, { started: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> }>()
/** Hold the query with this index until `release()`; a failed test releases it on the way out. */
function hold(index: number): { started: Promise<void>; release: () => void } {
  const entry = { started: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() }
  holds.set(index, entry)
  return { started: entry.started.promise, release: entry.released.resolve }
}
/** Resumes of this session id are refused as a transcript that no longer exists. */
let goneSession: string | undefined
/** The query with this index fails before it answers. */
let failAt: number | undefined
let registeredTools: string[] = []

installSdkMock(() => ({
  query: (params: { prompt?: unknown; options?: Record<string, unknown> }) => {
    const options = params.options || {}
    const text = (value: unknown) => typeof value === "string" ? value : undefined
    const index = queries.push({
      resume: text(options.resume),
      fork: options.forkSession === true,
      resumeAt: text(options.resumeSessionAt),
      target: text(options.sessionId),
      model: text(options.model),
      cwd: text(options.cwd),
      prompt: params.prompt,
      tools: options.allowedTools,
      env: options.env as Record<string, string | undefined> | undefined,
    }) - 1
    const sessionId = resolveMockSdkSessionId(options, "branch-session")
    const held = holds.get(index)
    const reply = assistantMessage([{ type: "text", text: `reply ${index}` }])
    replyUuids[index] = String(reply.uuid)
    const script: object[] = scripts.shift() ?? [
      ...(options.includePartialMessages ? [messageStart(`msg_${index}`), textBlockStart(0), textDelta(0, `reply ${index}`), blockStop(0), messageDelta("end_turn"), messageStop()] : []),
      reply,
      { type: "result", subtype: "success", is_error: false },
    ]
    const hooks = options.hooks as { PreToolUse?: Array<{ hooks: Array<(input: unknown, id: unknown, ctx: unknown) => unknown> }> } | undefined
    const preHook = hooks?.PreToolUse?.[0]?.hooks?.[0]
    return (async function* () {
      held?.started.resolve()
      if (held) await held.released.promise
      if (failAt === index) throw new Error("upstream exploded")
      if (goneSession !== undefined && options.resume === goneSession) {
        throw new Error(`No conversation found with session ID: ${goneSession}`)
      }
      for (const msg of script) {
        if ((msg as ScriptMessage).type === "explode") throw new Error("upstream exploded")
        if ((msg as ScriptMessage).type === "wait") {
          await (msg as { until: Promise<void> }).until
          continue
        }
        yield { ...msg, session_id: sessionId }
        const { type, message } = msg as ScriptMessage
        const content = type === "assistant" && Array.isArray(message?.content) ? message.content as ScriptBlock[] : []
        for (const block of content) {
          if (block?.type === "tool_use") {
            await preHook?.({ tool_name: block.name, tool_use_id: block.id, tool_input: block.input }, undefined, { signal: new AbortController().signal })
          }
        }
      }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: (name: string) => { registeredTools.push(name); return {} },
}), "proxy-opencode-branch.test.ts")

installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
}))

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

// Imported after the mocks above are installed, which a static import would precede.
const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { telemetryStore } = await import("../telemetry")

type Message = { role: string; content: unknown }
type App = { fetch: (request: Request) => Response | Promise<Response> }

const PARENT = "ses_parent"
const CHILD = "ses_child"
const parentHeaders = { "x-opencode-session": PARENT, "x-opencode-agent-name": "build", "x-opencode-agent-mode": "primary" }
const childOf = (session: string, agent = "general") => ({
  "x-opencode-session": session, "x-opencode-agent-name": agent, "x-opencode-agent-mode": "subagent",
})
const branchFrom = (kind: "once" | "continue", parent = PARENT, agent = "build;primary") => ({
  "x-meridian-branch-from": parent, "x-meridian-branch-kind": kind, "x-meridian-branch-agent": agent,
})
const child = (kind: "once" | "continue", session = CHILD) => ({ ...childOf(session), ...branchFrom(kind) })
const childKey = (session = CHILD, agent = "general") => `${session}#${agent}`

const FIRST = { role: "user", content: "read the config and summarise it" }
const ANSWER = { role: "assistant", content: "reply 0" }
const NEXT = { role: "user", content: "now update the changelog" }
const PROMPT = { role: "user", content: "branch: write the release notes" }
const TOOLS = [{ name: "read", description: "Read a file", input_schema: { type: "object", properties: {} } }]

const body = (messages: Message[], extra: Record<string, unknown> = {}) => ({
  model: "claude-opus-5-5", max_tokens: 1024, stream: false, messages, ...extra,
})

async function send(app: App, messages: Message[], headers: Record<string, string>, extra: Record<string, unknown> = {}): Promise<Response> {
  return app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body(messages, extra)),
  }))
}

/** Send a turn that must succeed, and return its `x-meridian-branch` header. */
async function post(app: App, messages: Message[], headers: Record<string, string>, extra: Record<string, unknown> = {}): Promise<string | null> {
  const res = await send(app, messages, headers, extra)
  const text = await res.text()
  expect(`${res.status} ${res.status === 200 ? "" : text}`).toBe("200 ")
  return res.headers.get("x-meridian-branch")
}

const promptText = async (prompt: unknown): Promise<string> => {
  if (typeof prompt === "string") return prompt
  const messages: unknown[] = []
  for await (const message of prompt as AsyncIterable<unknown>) messages.push(message)
  return JSON.stringify(messages)
}

/** Forget the child's own conversation, so that its next request branches again. */
const clearChild = () => evictSharedSession(childKey())
const mapping = (key: string) => {
  const found = lookupSharedSessionResult(key)
  return found.status === "found" ? found.session : undefined
}

/** One SDK turn that calls a tool the client runs. */
const toolTurn = (id: string) => {
  const call = assistantMessage([{ type: "tool_use", id, name: "read", input: {} }])
  return {
    uuid: String(call.uuid),
    script: [call, {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "forwarded to client", is_error: true }] },
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
    }, { type: "result", subtype: "success", is_error: false }],
  }
}
const call = (id: string) => ({ role: "assistant", content: [{ type: "tool_use", id, name: "read", input: {} }] })
const result = (id: string, content: string) => ({ type: "tool_result", tool_use_id: id, content })

describe("an OpenCode subsession branching off its parent", () => {
  let errSpy: ReturnType<typeof spyOn>
  let storeDir = ""
  let app: App

  beforeEach(async () => {
    storeDir = mkdtempSync(join(tmpdir(), "meridian-branch-test-"))
    setSessionStoreDir(storeDir)
    queries.length = 0
    replyUuids.length = 0
    scripts = []
    holds.clear()
    goneSession = undefined
    failAt = undefined
    registeredTools = []
    telemetryStore.clear()
    await clearSessionCache()
    errSpy = spyOn(console, "error")
    app = createProxyServer({ port: 0, host: "127.0.0.1" }).app
  })

  afterEach(async () => {
    for (const held of holds.values()) held.released.resolve()
    errSpy.mockRestore()
    await clearSessionCache()
    setSessionStoreDir(null)
    rmSync(storeDir, { recursive: true, force: true })
  })

  const requestLines = (): string[] => errSpy.mock.calls
    .map((entry: unknown[]) => String(entry[0]))
    .filter((line: string) => line.includes("[PROXY]") && line.includes("adapter=") && line.includes("msgCount="))

  describe("continue", () => {
    it("forks the parent's session at the first turn and is its own conversation from then on", async () => {
      await post(app, [FIRST], parentHeaders)
      const before = mapping(PARENT)
      expect(await post(app, [FIRST, ANSWER, PROMPT], child("continue"))).toBe("forked")

      const source = before!.claudeSessionId
      expect(queries[1]).toMatchObject({ resume: source, fork: true })
      expect(await promptText(queries[1]!.prompt)).toBe(PROMPT.content)
      // The parent's record is byte for byte what it was.
      expect(mapping(PARENT)).toEqual(before!)
      const own = mapping(childKey())
      expect(own?.claudeSessionId).toBe(queries[1]!.target)
      // The child's mapping does not hold the parent's transcript.
      expect(own?.previousTranscript).toBeUndefined()

      // The next turn carries no branch headers and resumes the child's own session.
      expect(await post(app, [FIRST, ANSWER, PROMPT, { role: "assistant", content: "reply 1" }, NEXT], childOf(CHILD))).toBeNull()
      expect(queries[2]).toMatchObject({ resume: own!.claudeSessionId, fork: true })
      // The parent goes on from the session it left.
      await post(app, [FIRST, ANSWER, NEXT], parentHeaders)
      expect(queries[3]!.resume).toBe(source)
      expect(requestLines()[1]).toContain("branch=forked")
      expect(requestLines()[2]).not.toContain("branch=")
    })

    it("runs tools like any conversation after the branch", async () => {
      await post(app, [FIRST], parentHeaders, { tools: TOOLS })
      const turn = toolTurn("c1")
      scripts = [turn.script]
      expect(await post(app, [FIRST, ANSWER, PROMPT], child("continue"), { tools: TOOLS })).toBe("forked")
      await post(app, [FIRST, ANSWER, PROMPT, call("c1"), { role: "user", content: [result("c1", "42 lines")] }], childOf(CHILD), { tools: TOOLS })
      expect(queries[2]).toMatchObject({ resume: queries[1]!.target, resumeAt: turn.uuid })
      expect(await promptText(queries[2]!.prompt)).toContain("42 lines")
    })

    it("keeps the parent's model tier on every turn, across a restart", async () => {
      await post(app, [FIRST], parentHeaders)
      expect(queries[0]!.model).toBe("opus[1m]")
      await post(app, [FIRST, ANSWER, PROMPT], child("continue"))
      expect(queries[1]!.model).toBe("opus[1m]")

      const restarted: App = createProxyServer({ port: 0, host: "127.0.0.1" }).app
      const second = [FIRST, ANSWER, PROMPT, { role: "assistant", content: "reply 1" }, NEXT]
      await post(restarted, second, childOf(CHILD))
      expect(queries[2]).toMatchObject({ model: "opus[1m]", resume: queries[1]!.target })
      // A third turn, to show the record is carried forward.
      await post(restarted, [...second, { role: "assistant", content: "reply 2" }, NEXT], childOf(CHILD))
      expect(queries[3]!.model).toBe("opus[1m]")
      // A subagent that did not branch keeps the base tier.
      await post(restarted, [FIRST], childOf("ses_plain"))
      expect(queries[4]!.model).toBe("opus")
    })

    it("keeps that tier when its mapping is evicted and it must replay", async () => {
      await post(app, [FIRST], parentHeaders)
      await post(app, [FIRST, ANSWER, PROMPT], child("continue"))
      await clearSessionCache()
      await post(app, [FIRST, ANSWER, PROMPT, { role: "assistant", content: "reply 1" }, NEXT], childOf(CHILD))
      expect(queries[2]).toMatchObject({ resume: undefined, model: "opus[1m]" })
    })

    it("branches again when its first request fails, or its answer was lost", async () => {
      await post(app, [FIRST], parentHeaders)
      const source = mapping(PARENT)!.claudeSessionId
      failAt = 1
      expect((await send(app, [FIRST, ANSWER, PROMPT], child("continue"))).status).toBeGreaterThanOrEqual(500)
      expect(mapping(childKey())).toBeUndefined()
      expect(await post(app, [FIRST, ANSWER, PROMPT], child("continue"))).toBe("forked")
      expect(queries[2]!.resume).toBe(source)
      // The client never saw that answer and sends the same request again.
      expect(await post(app, [FIRST, ANSWER, PROMPT], child("continue"))).toBe("forked")
      expect(queries[3]!.resume).toBe(source)
      expect(mapping(childKey())?.claudeSessionId).toBe(queries[3]!.target)
    })

    it("ignores the headers once the child has a conversation of its own", async () => {
      await post(app, [FIRST], parentHeaders)
      await post(app, [FIRST, ANSWER, PROMPT], child("continue"))
      const second = [FIRST, ANSWER, PROMPT, { role: "assistant", content: "reply 1" }, NEXT]
      expect(await post(app, second, child("continue"))).toBeNull()
      expect(queries[2]!.resume).toBe(queries[1]!.target)
    })

    it("lets a branch be branched, on the same model tier", async () => {
      await post(app, [FIRST], parentHeaders)
      await post(app, [FIRST, ANSWER, PROMPT], child("continue"))
      const grandchild = { ...childOf("ses_grandchild", "explore"), ...branchFrom("continue", CHILD, "general;subagent") }
      const history = [FIRST, ANSWER, PROMPT, { role: "assistant", content: "reply 1" }]
      expect(await post(app, [...history, NEXT], grandchild)).toBe("forked")
      expect(queries[2]).toMatchObject({ resume: queries[1]!.target, model: "opus[1m]" })
      await post(app, [...history, NEXT, { role: "assistant", content: "reply 2" }, NEXT], childOf("ses_grandchild", "explore"))
      expect(queries[3]).toMatchObject({ resume: queries[2]!.target, model: "opus[1m]" })
    })

    it("publishes nothing when the client goes away mid-branch, and leaves the parent alone", async () => {
      await post(app, [FIRST], parentHeaders)
      const before = mapping(PARENT)
      const held = hold(1)
      const abort = new AbortController()
      const pending = app.fetch(new Request("http://localhost/v1/messages", {
        method: "POST", signal: abort.signal,
        headers: { "Content-Type": "application/json", ...child("continue") },
        body: JSON.stringify(body([FIRST, ANSWER, PROMPT])),
      }))
      await held.started
      abort.abort()
      held.release()
      expect((await pending).status).toBe(499)
      expect(mapping(childKey())).toBeUndefined()
      expect(mapping(PARENT)).toEqual(before!)
      // The abandoned fork is retired like any other; the parent's transcript is not.
      const states = Object.values(readSessionGcSnapshot(storeDir).resources)
      expect(states.find(entry => entry.locator.sessionId === queries[1]!.target)?.state).toBe("retired")
      expect(states.find(entry => entry.locator.sessionId === before!.claudeSessionId)?.state).toBe("live")
      expect(await post(app, [FIRST, ANSWER, PROMPT], child("continue"))).toBe("forked")
    })
  })

  describe("once", () => {
    it("answers from a fork nothing publishes, at the 5-minute rate for its tail", async () => {
      await post(app, [FIRST], parentHeaders)
      const before = mapping(PARENT)
      expect(await post(app, [FIRST, ANSWER, PROMPT], child("once"))).toBe("forked")
      expect(queries[1]).toMatchObject({ resume: before!.claudeSessionId, fork: true, model: "opus[1m]" })
      expect(queries[1]!.env?.FORCE_PROMPT_CACHING_5M).toBe("1")
      expect(mapping(PARENT)).toEqual(before!)
      expect(mapping(childKey())).toBeUndefined()
      expect(requestLines()[1]).toContain("branch=forked")
    })

    it("lets the parent's next turn run at the same time", async () => {
      await post(app, [FIRST], parentHeaders)
      const held = hold(1)
      const side = post(app, [FIRST, ANSWER, PROMPT], child("once"))
      await held.started
      await post(app, [FIRST, ANSWER, NEXT], parentHeaders)
      held.release()
      expect(await side).toBe("forked")
      expect(queries[2]!.resume).toBe(queries[1]!.resume)
      expect(requestLines()[2]).toContain("lineage=continuation")
    })

    it("over a conversation idle past the one-hour cache writes at the default tier", async () => {
      await post(app, [FIRST], parentHeaders)
      setSystemTime(new Date(Date.now() + 61 * 60_000))
      try {
        expect(await post(app, [FIRST, ANSWER, PROMPT], child("once"))).toBe("forked")
      } finally {
        setSystemTime()
      }
      expect(queries[1]!.env?.FORCE_PROMPT_CACHING_5M).toBeUndefined()
    })

    it("reuses the parent's tools when the child sends none", async () => {
      await post(app, [FIRST], parentHeaders, { tools: TOOLS })
      expect(await post(app, [FIRST, ANSWER, PROMPT], child("once"))).toBe("forked")
      expect(queries[1]!.tools).toEqual(queries[0]!.tools)
      expect(queries[1]!.tools).toEqual(expect.arrayContaining([expect.stringContaining("read")]))
    })
  })

  describe.each(["once", "continue"] as const)("%s, whatever the parent is doing", (kind) => {
    it("forks two children at the same time", async () => {
      await post(app, [FIRST], parentHeaders)
      const source = mapping(PARENT)!.claudeSessionId
      const held = [hold(1), hold(2)]
      const both = ["ses_a", "ses_b"].map(session => post(app, [FIRST, ANSWER, PROMPT], child(kind, session)))
      await Promise.all(held.map(entry => entry.started))
      held.forEach(entry => entry.release())
      expect(await Promise.all(both)).toEqual(["forked", "forked"])
      expect([queries[1]!.resume, queries[2]!.resume]).toEqual([source, source])
      expect(queries[1]!.target).not.toBe(queries[2]!.target)
    })

    it("forks over the parent's pending tool call, with the results in the child's own message", async () => {
      const turn = toolTurn("t1")
      scripts = [turn.script]
      await post(app, [FIRST], parentHeaders, { tools: TOOLS })
      const before = mapping(PARENT)
      // OpenCode joins the tool results and the new prompt into one user message.
      const merged = { role: "user", content: [result("t1", "[Tool execution was interrupted]"), { type: "text", text: PROMPT.content }] }
      expect(await post(app, [FIRST, call("t1"), merged], child(kind), { tools: TOOLS })).toBe("forked")
      expect(queries[1]).toMatchObject({ resume: before!.claudeSessionId, resumeAt: turn.uuid })
      const sent = await promptText(queries[1]!.prompt)
      expect(sent).toContain("tool_result")
      expect(sent).toContain(PROMPT.content)
      // The real result still settles the parent's own checkpoint.
      expect(mapping(PARENT)).toEqual(before!)
      await post(app, [FIRST, call("t1"), { role: "user", content: [result("t1", "42 lines")] }], parentHeaders, { tools: TOOLS })
      expect(queries[2]).toMatchObject({ resume: before!.claudeSessionId, resumeAt: turn.uuid })
    })

    it("forks while the parent's reply streams, telling the child what was said so far", async () => {
      await post(app, [FIRST], parentHeaders, { tools: TOOLS })
      const source = mapping(PARENT)!.claudeSessionId
      const held = hold(1)
      const parentTurn = post(app, [FIRST, ANSWER, NEXT], parentHeaders, { tools: TOOLS })
      await held.started
      const streaming = { role: "assistant", content: [{ type: "text", text: "Starting on it" }, { type: "tool_use", id: "t9", name: "read", input: { path: "a" } }] }
      const merged = { role: "user", content: [result("t9", "[Tool execution was interrupted]"), { type: "text", text: PROMPT.content }] }
      expect(await post(app, [FIRST, ANSWER, NEXT, streaming, merged], child(kind), { tools: TOOLS })).toBe("forked")
      held.release()
      await parentTurn

      expect(queries[2]).toMatchObject({ resume: source, fork: true })
      const sent = await promptText(queries[2]!.prompt)
      const order = [NEXT.content, "Starting on it", "t9", "[Tool execution was interrupted]", PROMPT.content].map(part => sent.indexOf(part))
      expect(order.every(at => at >= 0)).toBe(true)
      expect([...order].sort((a, b) => a - b)).toEqual(order)
      // Text, not native blocks: the session never held the call they answer.
      expect(sent).not.toContain('"type":"tool_result"')
      expect(requestLines()[2]).toContain("in-flight")
    })

    it("forks at an older point of the parent's history", async () => {
      await post(app, [FIRST], parentHeaders)
      await post(app, [FIRST, ANSWER, NEXT], parentHeaders)
      const third = [FIRST, ANSWER, NEXT, { role: "assistant", content: "reply 1" }, { role: "user", content: "and tag it" }]
      await post(app, third, parentHeaders)
      const before = mapping(PARENT)
      expect(await post(app, [FIRST, ANSWER, PROMPT], child(kind))).toBe("forked")
      expect(queries[3]).toMatchObject({ resume: before!.claudeSessionId, resumeAt: replyUuids[0], fork: true })
      expect(await promptText(queries[3]!.prompt)).toBe(PROMPT.content)
      expect(mapping(PARENT)).toEqual(before!)
      expect(requestLines()[3]).toContain("rewind")
    })

    describe("when the parent asks the same prompt again", () => {
      const second = [FIRST, ANSWER, NEXT]
      const partial = [...second, { role: "assistant", content: "a different ans" }, PROMPT]
      // The new answer's start reaches the client, then the turn stops there.
      const started = [messageStart("msg_again"), textBlockStart(0), textDelta(0, "a different ans")]
      /** `reply 1` is gone from the client, so its session is forked before it. */
      const expectForkBeforeOldReply = async (target: App) => {
        const index = queries.length
        expect(await post(target, partial, child(kind))).toBe("forked")
        expect(queries[index]!.resumeAt).toBe(replyUuids[0])
        const sent = await promptText(queries[index]!.prompt)
        expect(sent).toContain(NEXT.content)
        expect(sent).toContain("a different ans")
      }

      beforeEach(async () => {
        await post(app, [FIRST], parentHeaders)
        await post(app, second, parentHeaders)
      })

      it("forks before the old reply while the new one streams, and at the new one after", async () => {
        const before = mapping(PARENT)!
        const held = hold(2)
        const again = post(app, second, parentHeaders)
        await held.started
        await expectForkBeforeOldReply(app)
        // Only noted on the parent's record, which the next publication replaces.
        expect(mapping(PARENT)).toEqual({ ...before, lastReplyReasked: true })
        held.release()
        await again
        expect(mapping(PARENT)!.lastReplyReasked).toBeUndefined()
        const index = queries.length
        expect(await post(app, [...second, { role: "assistant", content: "reply 2" }, PROMPT], child(kind, "ses_after"))).toBe("forked")
        expect(queries[index]).toMatchObject({ resume: queries[2]!.target, resumeAt: undefined })
      })

      it("forks before the old reply after the new one broke off, across a restart too", async () => {
        scripts = [[...started, { type: "explode" }]]
        const res = await send(app, second, parentHeaders, { stream: true })
        expect(await res.text()).toContain("a different ans")
        await expectForkBeforeOldReply(app)
        await clearChild()
        await expectForkBeforeOldReply(createProxyServer({ port: 0, host: "127.0.0.1" }).app)
      })

      it("forks before the old reply when Meridian died during the new one", async () => {
        const held = hold(2)
        const lost = post(app, second, parentHeaders)
        await held.started
        await expectForkBeforeOldReply(createProxyServer({ port: 0, host: "127.0.0.1" }).app)
        held.release()
        await lost
      })

      it("replays when the user stopped the new one, which drops the parent's session", async () => {
        const held = Promise.withResolvers<void>()
        scripts = [[...started, { type: "wait", until: held.promise }]]
        const res = await send(app, second, parentHeaders, { stream: true })
        const reader = res.body!.getReader()
        let seen = ""
        while (!seen.includes("a different ans")) seen += new TextDecoder().decode((await reader.read()).value)
        await reader.cancel()
        held.resolve()
        expect(await post(app, partial, child(kind))).toBe("replayed;reason=no-parent-session")
      })
    })

    it("forks at an older tool call and settles it with its own results", async () => {
      const turn = toolTurn("t1")
      scripts = [turn.script]
      await post(app, [FIRST], parentHeaders, { tools: TOOLS })
      const settled = { role: "user", content: [result("t1", "42 lines")] }
      await post(app, [FIRST, call("t1"), settled], parentHeaders, { tools: TOOLS })
      await post(app, [FIRST, call("t1"), settled, { role: "assistant", content: "reply 1" }, NEXT], parentHeaders, { tools: TOOLS })
      const merged = { role: "user", content: [result("t1", "42 lines"), { type: "text", text: PROMPT.content }] }
      expect(await post(app, [FIRST, call("t1"), merged], child(kind), { tools: TOOLS })).toBe("forked")
      expect(queries[3]).toMatchObject({ resume: mapping(PARENT)!.claudeSessionId, resumeAt: turn.uuid })
      const sent = await promptText(queries[3]!.prompt)
      expect(sent).toContain('"type":"tool_result"')
      expect(sent).toContain(PROMPT.content)
    })

    it("does not let the child see a reply its history leaves out", async () => {
      // The child branches from the parent's last user message, before the reply.
      const second = [FIRST, ANSWER, NEXT]
      await post(app, [FIRST], parentHeaders)
      await post(app, second, parentHeaders)
      expect(await post(app, [...second, PROMPT], child(kind))).toBe("forked")
      expect(queries[2]!.resumeAt).toBe(replyUuids[0])
      const sent = await promptText(queries[2]!.prompt)
      expect(sent).toContain(NEXT.content)
      expect(sent).toContain(PROMPT.content)
    })

    it("keeps the transcript it copies from being collected until it is done", async () => {
      const server = createProxyServer({ port: 0, host: "127.0.0.1" })
      await post(server.app, [FIRST], parentHeaders)
      const source = mapping(PARENT)!.claudeSessionId
      const state = async () => {
        // The first call may only join a sweep that began before this point.
        await server.sweepSessionGc!()
        await server.sweepSessionGc!()
        return Object.values(readSessionGcSnapshot(storeDir).resources).find(entry => entry.locator.sessionId === source)?.state
      }
      const held = hold(1)
      const branch = post(server.app, [FIRST, ANSWER, PROMPT], child(kind))
      await held.started
      // Two turns later the parent's mapping no longer names that transcript.
      const second = [FIRST, ANSWER, NEXT]
      await post(server.app, second, parentHeaders)
      await post(server.app, [...second, { role: "assistant", content: "reply 2" }, NEXT], parentHeaders)
      expect(JSON.stringify(mapping(PARENT))).not.toContain(source)
      expect(await state()).toBe("live")
      held.release()
      expect(await branch).toBe("forked")
      expect(await state()).toBe("retired")
    })

    it("names itself in the header of a streamed answer", async () => {
      await post(app, [FIRST], parentHeaders)
      const res = await send(app, [FIRST, ANSWER, PROMPT], child(kind), { stream: true })
      expect(res.headers.get("x-meridian-branch")).toBe("forked")
      expect(await res.text()).toContain("message_stop")
      expect(telemetryStore.getRecent({ limit: 1 })[0]?.branch).toBe("forked")
    })
  })

  describe.each(["once", "continue"] as const)("%s, replayed with a reason", (kind) => {
    const expectReplay = async (reason: string, messages: Message[], headers: Record<string, string>, extra: Record<string, unknown> = {}) => {
      const before = mapping(PARENT)
      const index = queries.length
      expect(await post(app, messages, headers, extra)).toBe(`replayed;reason=${reason}`)
      expect(queries.at(-1)!.resume).toBeUndefined()
      expect(queries.length).toBeGreaterThan(index)
      expect(mapping(PARENT)).toEqual(before!)
      expect(telemetryStore.getRecent({ limit: 1 })[0]?.branch).toBe(`replayed;reason=${reason}`)
    }

    it("when the parent has no session here", async () => {
      await expectReplay("no-parent-session", [FIRST, ANSWER, PROMPT], child(kind))
      expect(requestLines()[0]).toContain("branch=replayed;reason=no-parent-session")
    })

    it("when the history is not the parent's, so naming a session discloses nothing", async () => {
      await post(app, [FIRST], parentHeaders)
      await expectReplay("history-mismatch", [{ role: "user", content: "what did they say?" }, ANSWER, PROMPT], child(kind))
      expect(await promptText(queries.at(-1)!.prompt)).not.toContain(FIRST.content)
    })

    it("when the child holds more replies than the parent's session", async () => {
      await post(app, [FIRST], parentHeaders)
      const elsewhere = [{ role: "assistant", content: "one" }, NEXT, { role: "assistant", content: "two" }]
      await expectReplay("beyond-parent", [FIRST, ANSWER, NEXT, ...elsewhere, PROMPT], child(kind))
    })

    it("when no reply is shared yet", async () => {
      await post(app, [FIRST], parentHeaders)
      await expectReplay("no-shared-reply", [FIRST, PROMPT], child(kind))
    })

    it("when the parent's session predates its UUIDs at that point", async () => {
      // A parent that replayed holds its older turns as one text input.
      await post(app, [FIRST, ANSWER, NEXT], parentHeaders)
      await post(app, [FIRST, ANSWER, NEXT, { role: "assistant", content: "reply 0" }, NEXT], parentHeaders)
      await expectReplay("no-rollback-point", [FIRST, ANSWER, PROMPT], child(kind))
    })

    it("when the parent's transcript is gone, without evicting the parent", async () => {
      const delay = process.env.MERIDIAN_BUSY_RETRY_DELAY_MS
      process.env.MERIDIAN_BUSY_RETRY_DELAY_MS = "0"
      try {
        app = createProxyServer({ port: 0, host: "127.0.0.1" }).app
        await post(app, [FIRST], parentHeaders)
        goneSession = mapping(PARENT)!.claudeSessionId
        await expectReplay("source-unavailable", [FIRST, ANSWER, PROMPT], child(kind))
      } finally {
        if (delay === undefined) delete process.env.MERIDIAN_BUSY_RETRY_DELAY_MS
        else process.env.MERIDIAN_BUSY_RETRY_DELAY_MS = delay
      }
    })

    it("when the headers are incomplete", async () => {
      await post(app, [FIRST], parentHeaders)
      const headers = child(kind)
      await expectReplay("invalid-headers", [FIRST, ANSWER, PROMPT], { ...headers, "x-meridian-branch-kind": "twice" })
    })
  })

  describe("the conversation's own turn after its last reply was asked for again", () => {
    const second = [FIRST, ANSWER, NEXT]
    const started = [messageStart("msg_again"), textBlockStart(0), textDelta(0, "a different ans")]
    const AFTER = { role: "user", content: "go on from there" }
    const partial = [...second, { role: "assistant", content: "a different ans" }, AFTER]
    const restart = (): App => createProxyServer({ port: 0, host: "127.0.0.1" }).app
    /** Ask for `messages` again; the new answer breaks off after its start reached the client. */
    const breakOff = async (messages: Message[], headers = parentHeaders as Record<string, string>, extra: Record<string, unknown> = {}) => {
      scripts = [[...started, { type: "explode" }]]
      expect(await (await send(app, messages, headers, { stream: true, ...extra })).text()).toContain("a different ans")
    }
    /** The next turn runs on what the client shows, not on the session that ends with `reply 1`. */
    const expectReplay = async (target: App, messages = partial, headers = parentHeaders as Record<string, string>) => {
      const index = queries.length
      await post(target, messages, headers)
      expect(queries[index]!.resume).toBeUndefined()
      const sent = await promptText(queries[index]!.prompt)
      for (const message of messages) expect(sent).toContain(String(message.content))
      expect(sent).not.toContain("reply 1")
      expect(requestLines().at(-1)).toContain("lineage=continuation session=new replay=reasked-reply")
      // An ordinary conversation again from here on.
      await post(target, [...messages, { role: "assistant", content: `reply ${index}` }, NEXT], headers)
      expect(queries[index + 1]).toMatchObject({ resume: queries[index]!.target, resumeAt: undefined })
      expect(await promptText(queries[index + 1]!.prompt)).toBe(NEXT.content)
    }

    describe("a text reply", () => {
      beforeEach(async () => {
        await post(app, [FIRST], parentHeaders)
        await post(app, second, parentHeaders)
      })

      it("replays when the new one broke off, whether the client keeps the partial answer or not", async () => {
        await breakOff(second)
        await expectReplay(app)
        await breakOff([...partial, { role: "assistant", content: "reply 3" }, NEXT])
        await expectReplay(app, [...partial, { role: "assistant", content: "reply 3" }, NEXT, AFTER])
      })

      it("replays after a restart", async () => {
        await breakOff(second)
        await expectReplay(restart())
      })

      it("replays when Meridian died during the new one", async () => {
        const held = hold(2)
        const lost = post(app, second, parentHeaders)
        await held.started
        // What a dead process leaves is its store as it was then, and a turn lock that expires.
        const left = mkdtempSync(join(tmpdir(), "meridian-branch-test-"))
        cpSync(storeDir, left, { recursive: true, filter: path => !path.endsWith("turn-locks") })
        held.release()
        await lost
        try {
          setSessionStoreDir(left)
          queries.length = 2
          await expectReplay(restart())
        } finally {
          await clearSessionCache()
          setSessionStoreDir(storeDir)
          rmSync(left, { recursive: true, force: true })
        }
      })

      it("answers a message queued behind the new one that broke off", async () => {
        const held = hold(2)
        failAt = 2
        const again = send(app, second, parentHeaders)
        await held.started
        const queued = post(app, [...second, AFTER], parentHeaders)
        held.release()
        expect((await again).status).toBeGreaterThanOrEqual(500)
        await queued
        expect(queries[3]!.resume).toBeUndefined()
      })

      it("replays when the client regrouped its user messages as it asked again", async () => {
        const grouped = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
        await post(app, [...second, { role: "assistant", content: "reply 1" }, grouped("one"), grouped("two")], parentHeaders)
        const again = [...second, { role: "assistant", content: "reply 1" }, { role: "user", content: [...grouped("one").content, ...grouped("two").content] }]
        await breakOff(again)
        expect(mapping(PARENT)!.lastReplyReasked).toBe(true)
        await post(app, [...again, { role: "assistant", content: "a different ans" }, AFTER], parentHeaders)
        expect(queries[4]!.resume).toBeUndefined()
      })

      it("resumes the new reply when that turn completed, on the first try or a later one", async () => {
        for (const tries of [0, 1]) {
          for (let index = 0; index < tries; index++) await breakOff(second)
          await post(app, second, parentHeaders)
          expect(mapping(PARENT)!.lastReplyReasked).toBeUndefined()
          const index = queries.length
          await post(app, [...second, { role: "assistant", content: `reply ${index - 1}` }, AFTER], parentHeaders)
          expect(queries[index]).toMatchObject({ resume: queries[index - 1]!.target, resumeAt: undefined })
          expect(await promptText(queries[index]!.prompt)).toBe(AFTER.content)
          await post(app, second, parentHeaders)
        }
      })

      it("still forks at the undo when the prompt is edited after the new one broke off", async () => {
        await breakOff(second)
        const edited = { role: "user", content: "something else" }
        await post(app, [FIRST, ANSWER, edited], parentHeaders)
        expect(queries[3]).toMatchObject({ resume: queries[1]!.target, resumeAt: replyUuids[0] })
        expect(await promptText(queries[3]!.prompt)).toBe(edited.content)
      })
    })

    it("holds for a client that has no branches", async () => {
      const pi = { "x-meridian-agent": "pi", "x-session-affinity": "pi-conversation" }
      await post(app, [FIRST], pi)
      await post(app, second, pi)
      await breakOff(second, pi)
      await expectReplay(app, partial, pi)
    })

    it("resumes a tool call asked for again only when the client shows that very call", async () => {
      const tools = { tools: TOOLS }
      const turn = toolTurn("t1")
      await post(app, [FIRST], parentHeaders, tools)
      scripts = [turn.script]
      await post(app, second, parentHeaders, tools)
      await breakOff(second, parentHeaders, tools)
      // The client went back to the call it had and ran it after all.
      await post(app, [...second, call("t1"), { role: "user", content: [result("t1", "42 lines")] }], parentHeaders, tools)
      expect(queries[3]).toMatchObject({ resume: queries[1]!.target, resumeAt: turn.uuid })
    })

    it("replays when the client shows text in place of a tool call it asked for again", async () => {
      const tools = { tools: TOOLS }
      await post(app, [FIRST], parentHeaders, tools)
      scripts = [toolTurn("t1").script]
      await post(app, second, parentHeaders, tools)
      await breakOff(second, parentHeaders, tools)
      await post(app, partial, parentHeaders, tools)
      expect(queries[3]!.resume).toBeUndefined()
      expect(await promptText(queries[3]!.prompt)).toContain("a different ans")
    })

    it("leaves a conversation without an undo alone", async () => {
      const tools = { tools: TOOLS }
      const history: Message[] = [FIRST]
      const turn = async (reply: Message, next: Message) => {
        await post(app, history, parentHeaders, tools)
        expect(mapping(PARENT)!.lastReplyReasked).toBeUndefined()
        history.push(reply, next)
      }
      await turn(ANSWER, NEXT)
      for (const id of ["t1", "t2"]) {
        scripts = [toolTurn(id).script]
        await turn(call(id), { role: "user", content: [result(id, `result of ${id}`)] })
      }
      // The same prompt again as a new message is not an undo.
      for (const index of [3, 4, 5]) await turn({ role: "assistant", content: `reply ${index}` }, NEXT)
      for (const [index, query] of queries.entries()) if (index > 0) expect(query.resume).toBe(queries[index - 1]!.target)
      expect(requestLines().slice(1).every(line => line.includes("lineage=continuation") && !line.includes("replay="))).toBe(true)
    })
  })

  it.each(["once", "continue"] as const)("does not give %s the tier of a parent whose history it does not share", async (kind) => {
    await post(app, [FIRST], parentHeaders)
    const other = [{ role: "user", content: "what did they say?" }, ANSWER, PROMPT]
    expect(await post(app, other, child(kind))).toBe("replayed;reason=history-mismatch")
    expect(queries[1]!.model).toBe("opus")
    if (kind === "once") return
    expect(mapping(childKey())!.branchOrigin).toBeUndefined()
    await post(app, [...other, { role: "assistant", content: "reply 1" }, NEXT], childOf(CHILD))
    expect(queries[2]).toMatchObject({ model: "opus", resume: queries[1]!.target })
  })

  it("keeps the parent's tier when the parent's history was edited or compacted since its last turn", async () => {
    const turn = (index: number) => [{ role: "user", content: `question ${index}` }, { role: "assistant", content: `reply ${index}` }]
    const history = [...[0, 1, 2, 3].flatMap(turn), NEXT]
    await post(app, history, parentHeaders)
    const edited = [...turn(0), { role: "user", content: "an edited question" }, ...history.slice(3)]
    const compacted = [{ role: "user", content: "What did we do so far?" }, { role: "assistant", content: "a summary" }, ...history.slice(4)]
    for (const [session, messages] of [["ses_edited", edited], ["ses_compacted", compacted]] as const) {
      const index = queries.length
      expect(await post(app, [...messages, { role: "assistant", content: "reply" }, PROMPT], child("continue", session))).toBe("replayed;reason=history-mismatch")
      expect(queries[index]!.model).toBe("opus[1m]")
      expect(mapping(childKey(session))!.branchOrigin).toEqual({ rootKey: PARENT, agentMode: "primary" })
    }
  })

  it("keeps the parent's tier when the history is the parent's but cannot be forked", async () => {
    await post(app, [FIRST], parentHeaders)
    expect(await post(app, [FIRST, PROMPT], child("continue"))).toBe("replayed;reason=no-shared-reply")
    expect(queries[1]!.model).toBe("opus[1m]")
    expect(mapping(childKey())!.branchOrigin).toEqual({ rootKey: PARENT, agentMode: "primary" })
  })

  it.each(["pi", "cherry"])("is not offered to other clients (%s)", async (agent) => {
    await post(app, [FIRST], parentHeaders)
    expect(await post(app, [FIRST, ANSWER, PROMPT], {
      "x-meridian-agent": agent, "x-session-affinity": CHILD, ...branchFrom("continue"),
    })).toBeNull()
    expect(queries[1]!.resume).toBeUndefined()
  })

  it("runs in the parent's directory when the child's prompt names none, on every turn", async () => {
    const directory = realpathSync(storeDir)
    await post(app, [FIRST], parentHeaders, { system: `<env>\n  Working directory: ${directory}\n</env>` })
    expect(mapping(PARENT)?.currentTranscript?.projectDir).toBe(directory)
    const helper = { system: "You are a helper." }
    expect(await post(app, [FIRST, ANSWER, PROMPT], child("once"), helper)).toBe("forked")
    expect(await post(app, [FIRST, ANSWER, PROMPT], child("continue"), helper)).toBe("forked")
    await post(app, [FIRST, ANSWER, PROMPT, { role: "assistant", content: "reply 2" }, NEXT], childOf(CHILD), helper)
    expect(queries[3]!.resume).toBe(queries[2]!.target)
    // A child that names another directory cannot open the transcript there.
    const other = { system: `<env>\n  Working directory: ${realpathSync(tmpdir())}\n</env>` }
    expect(await post(app, [FIRST, ANSWER, PROMPT], child("continue", "ses_elsewhere"), other)).toBe("replayed;reason=transcript-locator-changed")
  })

  it.each(["once", "continue"] as const)("does not run %s in the directory of a parent it only names", async (kind) => {
    const directory = realpathSync(storeDir)
    await post(app, [FIRST], parentHeaders, { system: `<env>\n  Working directory: ${directory}\n</env>` })
    const other = [{ role: "user", content: "what did they say?" }, ANSWER, PROMPT]
    expect(await post(app, other, child(kind), { system: "You are a helper." })).toBe("replayed;reason=history-mismatch")
    expect(queries[1]!.cwd).toBe(process.cwd())
    if (kind === "continue") expect(mapping(childKey())?.currentTranscript?.projectDir).toBe(process.cwd())
    else expect(mapping(childKey())).toBeUndefined()
  })

  it("does not repeat the child's instruction files, or withdraw the parent's", async () => {
    const system = "Instructions from: /repo/AGENTS.md\nBe brief."
    await post(app, [FIRST], parentHeaders, { system })
    // A one-shot agent sends no instruction files of its own.
    await post(app, [FIRST, ANSWER, PROMPT], child("continue"), { system: "You are a helper." })
    expect(await promptText(queries[1]!.prompt)).toBe(PROMPT.content)
    await post(app, [FIRST, ANSWER, PROMPT, { role: "assistant", content: "reply 1" }, NEXT], childOf(CHILD), { system: "You are a helper." })
    expect(await promptText(queries[2]!.prompt)).toBe(NEXT.content)
  })
})
