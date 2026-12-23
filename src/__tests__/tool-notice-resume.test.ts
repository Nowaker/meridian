/**
 * A resumed passthrough session keeps the tool list and deferred-tools note
 * its first turn recorded, so Meridian tells it in the turn's input which
 * client tools arrived and which are away (planToolNotice).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import type { Options } from "@anthropic-ai/claude-agent-sdk"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { assistantMessage, withMockSdkSessionId } from "./helpers"

interface CapturedQuery {
  prompt: string | AsyncIterable<unknown>
  options: Options
}
const captured: Array<{ options: Options; prompt: string }> = []
const events: Array<{ event: string; data: unknown }> = []
installSdkMock(() => ({
  query: (params: CapturedQuery) => (async function* () {
    let prompt = ""
    if (typeof params.prompt === "string") prompt = params.prompt
    else for await (const message of params.prompt) prompt += JSON.stringify(message)
    captured.push({ options: params.options, prompt })
    yield withMockSdkSessionId(assistantMessage([{ type: "text", text: "acknowledged" }]), params.options)
  })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: { tool: () => {}, registerTool: () => ({}) } }),
  tool: () => ({}),
}), "tool-notice-resume.test.ts")
installLoggerMock(() => ({
  claudeLog: (event: string, data: unknown) => { events.push({ event, data }) },
  withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
}))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { lookupSharedSession, storeSharedSession } = await import("../proxy/sessionStore")

let savedPassthrough: string | undefined
beforeAll(() => {
  savedPassthrough = process.env.MERIDIAN_PASSTHROUGH
  process.env.MERIDIAN_PASSTHROUGH = "1"
})
afterAll(() => {
  if (savedPassthrough === undefined) delete process.env.MERIDIAN_PASSTHROUGH
  else process.env.MERIDIAN_PASSTHROUGH = savedPassthrough
})
beforeEach(async () => { await clearSessionCache(); captured.length = 0; events.length = 0 })

const tool = (name: string, deferred: boolean) => ({
  name, description: `client tool ${name}`, input_schema: { type: "object", properties: { x: { type: "string" } } },
  ...(deferred ? { defer_loading: true } : {}),
})
const A = tool("alpha", false), B = tool("beta", true), C = tool("gamma", true), D = tool("delta", false)

const clients = {
  opencode: (session: string) => ({ "x-opencode-session": session }),
  crush: (session: string) => ({ "user-agent": "Charm-Crush/0.87.0", "x-session-id": session }),
}

for (const [client, headersFor] of Object.entries(clients)) for (const stream of [false, true]) {
  describe(`tool notice on resume (${client}, stream=${stream})`, () => {
    const conversation = () => {
      const { app } = createProxyServer({ port: 0, host: "127.0.0.1", silent: true })
      const session = crypto.randomUUID()
      const messages: Array<{ role: string; content: string }> = [{ role: "user", content: "OWNED_HISTORY_TOOLS" }]
      const post = async (tools: unknown[]) => {
        const response = await app.fetch(new Request("http://localhost/v1/messages", {
          method: "POST", headers: { "content-type": "application/json", ...headersFor(session) },
          body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 128, stream, system: "You are a client.", tools, messages }),
        }))
        expect(response.status).toBe(200)
        await response.text()
        messages.push({ role: "assistant", content: "acknowledged" }, { role: "user", content: `Continue ${messages.length}.` })
        return captured.at(-1)!
      }
      const told = () => lookupSharedSession(session)?.toolNotice
      const short = (names: readonly string[] | undefined) => names?.map(name => name.replace(/^mcp__[^_]+(?:_[^_]+)*__/, ""))
      return { session, post, told, short }
    }

    it("tells a resumed session what arrived and what left: A,B -> +C -> -B -> A,B", async () => {
      const { session, post, told, short } = conversation()
      const first = await post([A, B])
      expect(first.options.resume).toBeUndefined()
      expect(first.prompt).not.toContain("<system-reminder>")
      expect(told()?.toolSearch).toBe(true)
      expect(short(told()?.names)).toEqual(["alpha", "beta"])
      // Stored beside the section digests, which keep the shape older builds accept.
      expect(lookupSharedSession(session)?.instructionSections).toEqual({ seen: {} })

      const added = await post([A, B, C])
      expect(added.options.resume).toBeDefined()
      expect(added.prompt).toContain("became available after your tool list was recorded")
      expect(added.prompt).toMatch(/select:mcp__[^`]*gamma/)
      expect(added.prompt).not.toContain("not available at the moment")
      expect(short(told()?.names)).toEqual(["alpha", "beta", "gamma"])

      const removed = await post([A, C])
      expect(removed.options.resume).toBeDefined()
      expect(removed.prompt).toContain("not available at the moment, though they may come back")
      expect(removed.prompt).toMatch(/mcp__\S*beta/)
      expect(removed.prompt).not.toContain("became available")
      expect(short(told()?.names)).toEqual(["alpha", "gamma"])

      const back = await post([A, B])
      expect(back.prompt).toMatch(/select:mcp__[^`]*beta/)
      expect(back.prompt).toMatch(/not available at the moment[\s\S]*gamma/)
      expect(short(told()?.names)).toEqual(["alpha", "beta"])
      expect(events.filter(entry => entry.event === "session.tool_notice_changed").map(entry => entry.data)).toEqual([
        { added: 1, removed: 0, full: false }, { added: 0, removed: 1, full: false }, { added: 1, removed: 1, full: false },
      ])
    })

    it("names only what left on a resumed turn with nothing deferred, whose tools arrive in full", async () => {
      const { post, told, short } = conversation()
      await post([A, B])
      const none = await post([A, D])
      expect(none.options.resume).toBeDefined()
      expect(none.prompt).toMatch(/not available at the moment[\s\S]*beta/)
      expect(none.prompt).not.toContain("became available")
      expect(short(told()?.names)).toEqual(["alpha", "delta"])
      expect(told()?.toolSearch).toBe(true)
      const again = await post([A, B])
      expect(again.prompt).toMatch(/select:mcp__[^`]*beta/)
      expect(again.prompt).toMatch(/not available at the moment[\s\S]*delta/)
    })

    it("adds nothing to a resumed turn whose tools did not change", async () => {
      const { post } = conversation()
      await post([A, B])
      const unchanged = await post([B, A])
      expect(unchanged.options.resume).toBeDefined()
      expect(unchanged.prompt).not.toContain("<system-reminder>")
      expect(unchanged.prompt).not.toContain("client tools")
      expect(events.some(entry => entry.event === "session.tool_notice_changed")).toBe(false)
    })

    it("sends the full current list once to a mapping published without a notice", async () => {
      const { session, post, told, short } = conversation()
      await post([A, B])
      const stored = lookupSharedSession(session)!
      // An old writer published no notice.
      await storeSharedSession(session, stored.claudeSessionId, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, null)
      expect(told()).toBeUndefined()
      const resumed = await post([A, B])
      expect(resumed.options.resume).toBeDefined()
      expect(resumed.prompt).toContain("Your tool list may be out of date")
      expect(resumed.prompt).toMatch(/alpha[\s\S]*beta/)
      expect(short(told()?.names)).toEqual(["alpha", "beta"])
      const next = await post([A, B])
      expect(next.prompt).not.toContain("<system-reminder>")
    })

    it("says nothing to a session that started without deferred tools", async () => {
      const { post, told } = conversation()
      await post([A])
      expect(told()?.toolSearch).toBe(false)
      const resumed = await post([A, B])
      expect(resumed.options.resume).toBeDefined()
      expect(resumed.prompt).not.toContain("<system-reminder>")
    })
  })
}
