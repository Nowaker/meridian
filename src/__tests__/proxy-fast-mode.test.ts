/**
 * Claude fast mode through the HTTP path and the mocked SDK: each query is told
 * its own speed, and what a request ran at is what Anthropic's answer said.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setSessionStoreDir } from "../proxy/sessionStore"
import { parseSSE, resolveMockSdkSessionId, streamEvent, textBlockStart, textDelta, blockStop, messageDelta, messageStop } from "./helpers"

type Settings = { fastMode?: boolean }

let sent: (boolean | undefined)[] = []
/** What Anthropic answers a fast request at; "standard" is an account without usage credits. */
let answersFastAt: "fast" | "standard" = "fast"
let fails = false

installSdkMock(() => ({
  query: ({ options = {} }: { options?: Record<string, unknown> }) => {
    const { fastMode } = options.settings as Settings
    sent.push(fastMode)
    if (fails) throw new Error("API Error: 500 upstream broke")
    const usage = { input_tokens: 1_000_000, output_tokens: 0, speed: fastMode ? answersFastAt : "standard" }
    const session_id = resolveMockSdkSessionId(options, "sdk-fast")
    const message = { id: `msg-${sent.length}`, type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: null }
    return (async function* () {
      if (options.includePartialMessages === true) {
        for (const event of [
          streamEvent({ type: "message_start", message: { ...message, content: [], usage } }),
          textBlockStart(0), textDelta(0, "ok"), blockStop(0), messageDelta("end_turn"), messageStop(),
        ]) yield { ...event, session_id }
      }
      yield {
        type: "assistant", uuid: `uuid-${sent.length}`, session_id,
        message: { ...message, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage },
      }
      // Claude Code still says "on" after Anthropic refused fast mode and it repeated the turn.
      yield { type: "result", subtype: "success", is_error: false, session_id, usage, fast_mode_state: fastMode ? "on" : "off" }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: { tool: () => {}, registerTool: () => ({}) } }),
  tool: () => ({}),
}), "proxy-fast-mode.test.ts")

installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
}))

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: { tool: () => {}, registerTool: () => ({}) } }),
}))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { telemetryStore } = await import("../telemetry")

const ENV_KEYS = ["MERIDIAN_CONFIG_DIR", "CLAUDE_CONFIG_DIR"]

describe("Claude fast mode through the proxy", () => {
  let dir: string
  const saved: Record<string, string | undefined> = {}

  // One directory for the whole file: a request releases its session lease after it has answered.
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "meridian-fast-mode-"))
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key]
      process.env[key] = join(dir, key)
    }
    setSessionStoreDir(join(dir, "sessions"))
  })

  beforeEach(async () => {
    await clearSessionCache()
    telemetryStore.clear()
    sent = []
    answersFastAt = "fast"
    fails = false
  })

  afterAll(() => {
    setSessionStoreDir(null)
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(dir, { recursive: true, force: true })
  })

  const createApp = () => createProxyServer({ port: 0, host: "127.0.0.1" }).app

  async function ask(app: ReturnType<typeof createApp>, body: Record<string, unknown>, session = "sess"): Promise<{ usage: { speed?: string }; row: Record<string, unknown> }> {
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-opencode-session": session },
      body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 64, messages: [{ role: "user", content: "hello" }], ...body }),
    }))
    expect(response.status).toBe(200)
    const text = await response.text()
    const usage = body.stream
      ? (parseSSE(text).find(frame => frame.event === "message_start")!.data as { message: { usage: { speed?: string } } }).message.usage
      : (JSON.parse(text) as { usage: { speed?: string } }).usage
    const rows = await (await app.fetch(new Request("http://localhost/telemetry/requests?limit=1"))).json() as Record<string, unknown>[]
    return { usage, row: rows[0]! }
  }

  for (const stream of [false, true]) {
    it(`runs a fast request in fast mode and says so (stream: ${stream})`, async () => {
      const { usage, row } = await ask(createApp(), { stream, speed: "fast" })
      expect(sent).toEqual([true])
      expect(usage.speed).toBe("fast")
      expect(row).toMatchObject({ requestedSpeed: "fast", effectiveSpeed: "fast", requestModel: "claude-opus-5-5" })
    })

    it(`reports standard speed when Anthropic did not serve fast (stream: ${stream})`, async () => {
      answersFastAt = "standard"
      const { usage, row } = await ask(createApp(), { stream, speed: "fast" })
      expect(sent).toEqual([true])
      expect(usage.speed).toBe("standard")
      expect(row).toMatchObject({ requestedSpeed: "fast", effectiveSpeed: "standard" })
    })
  }

  it("is back to standard on the conversation's next request without fast", async () => {
    const app = createApp()
    await ask(app, { speed: "fast" })
    const { row } = await ask(app, { messages: [
      { role: "user", content: "hello" }, { role: "assistant", content: "ok" }, { role: "user", content: "again" },
    ] })
    expect(sent).toEqual([true, false])
    expect(row).not.toHaveProperty("requestedSpeed")
    expect(row.effectiveSpeed).toBe("standard")
  })

  it("keeps the request on record for a model without fast mode, which runs at standard speed", async () => {
    for (const model of ["claude-opus-5-6", "claude-sonnet-5-5", "claude-opus-4-8", "claude-fable-5-3"]) {
      sent = []
      const { row } = await ask(createApp(), { model, speed: "fast" }, `sess-${model}`)
      expect(sent).toEqual([false])
      expect(row).toMatchObject({ requestModel: model, requestedSpeed: "fast", effectiveSpeed: "standard" })
    }
  })

  it("keeps the request on record when it fails", async () => {
    fails = true
    const app = createApp()
    for (const stream of [false, true]) {
      const response = await app.fetch(new Request("http://localhost/v1/messages", {
        method: "POST", headers: { "Content-Type": "application/json", "x-opencode-session": `sess-fails-${stream}` },
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 64, stream, speed: "fast", messages: [{ role: "user", content: "hello" }] }),
      }))
      await response.text()
      const [row] = await (await app.fetch(new Request("http://localhost/telemetry/requests?limit=1"))).json() as Record<string, unknown>[]
      expect(row).toMatchObject({ requestedSpeed: "fast", mode: stream ? "stream" : "non-stream" })
      expect(row).not.toHaveProperty("effectiveSpeed")
      expect(row!.error).toBeTruthy()
    }
  })

  it("prices the speed that ran, not the one asked for", async () => {
    const app = createApp()
    const total = async () => {
      const summary = await (await app.fetch(new Request("http://localhost/telemetry/summary"))).json() as { costEstimate: { totalUsd: number } }
      return summary.costEstimate.totalUsd
    }
    answersFastAt = "standard"
    await ask(app, { speed: "fast" })
    expect(await total()).toBeCloseTo(4, 6)
    answersFastAt = "fast"
    await ask(app, { speed: "fast" }, "sess-2")
    expect(await total()).toBeCloseTo(4 + 8, 6)
  })
})
