/**
 * Stage timings over HTTP on the Claude path: the echoed request id, the
 * Server-Timing header and the telemetry row that joins on it.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventSourceParserStream } from "eventsource-parser/stream"
import { Stream as AnthropicStream } from "@anthropic-ai/sdk/core/streaming"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import {
  assistantMessage, withMockSdkSessionId, messageStart, textBlockStart, textDelta,
  blockStop, messageDelta, messageStop,
} from "./helpers"

const MODEL_DELAY_MS = 40

/** Holds the mocked provider's answer after the CLI's init until released. */
let providerAnswers: Promise<void> = Promise.resolve()

installSdkMock(() => ({
  query: (params: { options?: { includePartialMessages?: boolean } }) =>
    (async function* () {
      yield withMockSdkSessionId({ type: "system", subtype: "init" }, params.options)
      await providerAnswers
      if (params.options?.includePartialMessages) {
        yield withMockSdkSessionId(messageStart(), params.options)
        yield withMockSdkSessionId(textBlockStart(), params.options)
        await new Promise(resolve => setTimeout(resolve, MODEL_DELAY_MS))
        for (const event of [textDelta(0, "ok"), blockStop(0), messageDelta(), messageStop()]) {
          yield withMockSdkSessionId(event, params.options)
        }
      }
      yield withMockSdkSessionId(assistantMessage([{ type: "text", text: "ok" }]), params.options)
    })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "stage-timings-http.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_context, callback) => callback() }))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }) }))

const sessionDir = mkdtempSync(join(tmpdir(), "stage-timings-http-"))
process.env.CLAUDE_PROXY_SESSION_DIR = sessionDir
delete process.env.MERIDIAN_API_KEY

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { resetProcessSdkSemaphoreForTests } = await import("../proxy/concurrency")
const { telemetryStore } = await import("../telemetry")
const { parseServerTimingNames } = await import("../proxy/stageClock")

function messages(stream: boolean, headers: Record<string, string> = {}) {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 64, stream, messages: [{ role: "user", content: "hello" }] }),
  })
}

function timing(header: string | null, name: string): { dur?: number; desc?: string } | undefined {
  for (const part of (header ?? "").split(",")) {
    const [entry, ...params] = part.trim().split(";")
    if (entry !== name) continue
    const out: { dur?: number; desc?: string } = {}
    for (const param of params) {
      const [key, value] = param.split("=")
      if (key === "dur") out.dur = Number(value)
      if (key === "desc") out.desc = value!.replace(/^"|"$/g, "")
    }
    return out
  }
  return undefined
}

const COMMENT = ": meridian-server-timing "

/** Total of the summable entries of one Server-Timing value, repeated names included. */
function summed(value: string): number {
  return value.split(",").map(part => part.trim()).filter(part => part.startsWith("meridian."))
    .reduce((sum, part) => sum + Number(/;dur=([0-9.]+)/.exec(part)?.[1] ?? 0), 0)
}

beforeEach(async () => {
  providerAnswers = Promise.resolve()
  resetProcessSdkSemaphoreForTests()
  await clearSessionCache()
  telemetryStore.clear()
})
afterAll(() => {
  rmSync(sessionDir, { recursive: true, force: true })
  delete process.env.CLAUDE_PROXY_SESSION_DIR
})

describe("stage timings on the Claude path", () => {
  it("echoes a valid caller id, sends summable stages, and keys the telemetry row by it", async () => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
    const id = "7f1c2d3e-0a1b-4c2d-8e3f-123456789abc"
    const res = await app.fetch(messages(false, { "x-request-id": id }))
    expect(res.status).toBe(200)
    await res.json()
    expect(res.headers.get("x-request-id")).toBe(id)

    const header = res.headers.get("server-timing")
    const names = parseServerTimingNames(header ?? "")
    expect(names).toContain("meridian.account")
    expect(names).toContain("meridian.sdk.spawn")
    expect(names).toContain("meridian-info.total")
    // Summable entries never exceed the request's total.
    const summed = names.filter(name => name.startsWith("meridian."))
      .reduce((sum, name) => sum + (timing(header, name)?.dur ?? 0), 0)
    expect(summed).toBeLessThanOrEqual(timing(header, "meridian-info.total")!.dur! + 0.5)

    const row = telemetryStore.getRecent({ limit: 10 }).find(metric => metric.requestId === id)
    expect(row?.stages?.map(span => span.name)).toContain("meridian.sdk.spawn")
    expect(row?.stages?.find(span => span.name === "meridian.queue" && span.detail === "sdk")?.attempt).toBe(1)
  })

  it("replaces an unsafe caller id with its own and echoes that", async () => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
    const res = await app.fetch(messages(false, { "x-request-id": "not a valid id" }))
    await res.json()
    const echoed = res.headers.get("x-request-id")
    expect(echoed).toMatch(/^[0-9a-f-]{36}$/)
    expect(telemetryStore.getRecent({ limit: 10 }).some(metric => metric.requestId === echoed)).toBe(true)
  })

  it("records the model's own time to first token on a streamed turn, apart from message_start", async () => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
    const id = "stream-turn-1"
    let answer = () => {}
    providerAnswers = new Promise(resolve => { answer = resolve })
    const res = await app.fetch(messages(true, { "x-request-id": id }))
    expect(res.status).toBe(200)
    expect(res.headers.get("x-request-id")).toBe(id)
    const header = res.headers.get("server-timing") ?? ""
    expect(header).toContain('meridian-info.flush;desc="before-upstream"')

    // The CLI has started and the provider has not answered: the client is
    // told now that every Meridian stage is over and the wait is the model's.
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let body = ""
    while (!body.includes("\n\n")) body += decoder.decode((await reader.read()).value, { stream: true })
    expect(body.startsWith(COMMENT)).toBe(true)
    expect(body).toContain('meridian-info.flush;desc="upstream-start"')
    expect(body).not.toContain("event:")
    answer()
    for (let read = await reader.read(); !read.done; read = await reader.read()) body += decoder.decode(read.value, { stream: true })

    const lines = body.split("\n")
    const order = lines.flatMap(line => line.startsWith(COMMENT) ? ["comment"] : line.startsWith("event: ") ? [line.slice(7)] : [])
    expect(order.slice(0, 6)).toEqual(["comment", "comment", "message_start", "content_block_start", "comment", "content_block_delta"])
    const [early, late, token] = lines.filter(line => line.startsWith(COMMENT)).map(line => line.slice(COMMENT.length))
    const summable = (value: string) => parseServerTimingNames(value).filter(name => name.startsWith("meridian."))
    expect(summable(early!)).toContain("meridian.sdk.spawn")
    expect(summable(early!)).not.toContain("meridian.upstream.headers")
    expect(timing(early!, "meridian.queue")?.desc).toBe("sdk")
    expect(summable(late!).filter(name => name !== "meridian.proxy")).toEqual(["meridian.upstream.headers"])
    expect(timing(late!, "meridian-info.flush")?.desc).toBe("message-start")
    expect(token).toMatch(/^meridian-info\.upstream\.ttft;dur=[0-9.]+$/)

    // Header and comments cover the request up to message_start once: their
    // sum is the last stage's end in the stored record, whatever the machine's pace.
    const stored = telemetryStore.getRecent({ limit: 10 }).find(metric => metric.requestId === id)!.stages!
      .find(span => span.name === "meridian.upstream.headers")!
    expect(Math.abs(summed(header) + summed(early!) + summed(late!) - (stored.start + stored.dur))).toBeLessThan(1)

    // Parsers get the comments among keepalives of both kinds.
    const firstFrame = body.indexOf("\n\n") + 2
    body = `: ping\n\n${body.slice(0, firstFrame)}event: ping\ndata: {"type":"ping"}\n\n${body.slice(firstFrame)}`

    // The AI SDK's Anthropic provider parses through eventsource-parser's
    // stream, Anthropic's own SDK through its decoder: neither sees the comments.
    const parsed: Array<{ event?: string; data: string }> = []
    await new Response(body).body!.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream())
      .pipeTo(new WritableStream({ write(event) { parsed.push({ event: event.event, data: event.data }) } }))
    expect(parsed.some(event => event.data.includes("meridian-server-timing"))).toBe(false)
    expect(parsed.slice(0, 2).map(event => event.event)).toEqual(["ping", "message_start"])
    expect(parsed.filter(event => event.event === "content_block_delta").map(event => JSON.parse(event.data).delta.text).join("")).toBe("ok")
    const anthropicEvents: Array<{ type: string; delta?: { text?: string } }> = []
    for await (const event of AnthropicStream.fromSSEResponse<{ type: string; delta?: { text?: string } }>(new Response(body), new AbortController())) {
      anthropicEvents.push(event)
    }
    expect(anthropicEvents[0]!.type).toBe("message_start")
    expect(anthropicEvents.flatMap(event => event.type === "content_block_delta" ? [event.delta?.text ?? ""] : []).join("")).toBe("ok")

    const row = telemetryStore.getRecent({ limit: 10 }).find(metric => metric.requestId === id)
    const names = row?.stages?.map(span => span.name) ?? []
    expect(names).toContain("meridian.upstream.headers")
    expect(names).toContain("meridian-info.upstream.ttft")
    // The delay sits between message_start and the first delta: it is the
    // model's time, not the wait for the provider's headers.
    expect(row!.upstreamTtftMs! - row!.stages!.find(span => span.name === "meridian.upstream.headers")!.dur).toBeGreaterThanOrEqual(MODEL_DELAY_MS - 5)
  })
})
