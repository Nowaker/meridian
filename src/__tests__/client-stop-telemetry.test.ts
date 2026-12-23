/**
 * A client that stops a streaming Claude turn is recorded as having cancelled
 * it (499), never as a Meridian or Anthropic failure, and its stop says
 * nothing about the account. Failures and stops the client did not make keep
 * their own status.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { messageStart, textBlockStart, textDelta, withMockSdkSessionId } from "./helpers"
import type { RequestMetric } from "../telemetry"

interface Turn {
  /** Forward an open text block before the turn ends. */
  readonly midBlock?: boolean
  readonly stderr?: string
  /** Fail with this instead of running until aborted. */
  readonly failure?: string
}

let turn: Turn = {}
let started = Promise.withResolvers<void>()

installSdkMock(() => ({
  query: (params: { options?: { abortController?: AbortController; stderr?: (data: string) => void } }) => (async function* () {
    const { options } = params
    const signal = options?.abortController?.signal
    if (!signal) throw new Error("missing SDK abort controller")
    if (turn.midBlock) {
      for (const event of [messageStart(), textBlockStart(0), textDelta(0, "partial answer")]) {
        yield withMockSdkSessionId(event, options)
      }
    }
    if (turn.stderr) options?.stderr?.(turn.stderr)
    if (turn.failure) throw new Error(turn.failure)
    const aborted = new Promise<never>((_resolve, reject) => {
      const stop = () => reject(new Error("Claude Code process aborted by user"))
      if (signal.aborted) stop()
      else signal.addEventListener("abort", stop, { once: true })
    })
    started.resolve()
    await aborted
  })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: { tool: () => {}, registerTool: () => ({}) } }),
  tool: () => ({}),
}), "client-stop-telemetry.test.ts")
installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
}))
installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { telemetryStore } = await import("../telemetry")

const RATE_LIMIT_STDERR = "mcp-server: 429 rate limit reached, backing off"

let proxy: ReturnType<typeof createProxyServer>
let recorded: Promise<RequestMetric>
let recordSpy: ReturnType<typeof spyOn>

beforeEach(async () => {
  turn = {}
  started = Promise.withResolvers<void>()
  await clearSessionCache()
  proxy = createProxyServer({ port: 0, host: "127.0.0.1", silent: true })
  const row = Promise.withResolvers<RequestMetric>()
  recorded = row.promise
  recordSpy = spyOn(telemetryStore, "record").mockImplementation((metric: RequestMetric) => { row.resolve(metric) })
})

afterEach(async () => {
  recordSpy.mockRestore()
  await proxy.closeBackend?.()
})

function send(session: string, signal?: AbortSignal): Promise<Response> {
  return Promise.resolve(proxy.app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-opencode-session": session },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 128, stream: true, messages: [{ role: "user", content: "hello" }] }),
    signal,
  })))
}

async function refusals(): Promise<unknown[]> {
  const page = await (await proxy.app.fetch(new Request("http://localhost/profiles/events"))).json() as { events: Array<{ kind: string }> }
  return page.events.filter(event => event.kind === "refused")
}

describe("telemetry of a stopped Claude stream", () => {
  it.each([
    { name: "before the first event", midBlock: false },
    { name: "in the middle of a block", midBlock: true },
  ])("records 499 when the client disconnects $name", async ({ midBlock }) => {
    turn = { midBlock }
    const client = new AbortController()
    const response = await send(`stop-disconnect-${midBlock}`, client.signal)
    expect(response.status).toBe(200)
    await started.promise
    client.abort("user pressed stop")

    expect(await recorded).toMatchObject({ status: 499, error: "request_cancelled", mode: "stream" })
  })

  it("records 499 when the client cancels the response body", async () => {
    const response = await send("stop-body-cancel")
    await started.promise
    await response.body!.cancel("user pressed stop")

    expect(await recorded).toMatchObject({ status: 499, error: "request_cancelled" })
  })

  it("does not read a stopped turn's stderr as the account refusing", async () => {
    turn = { stderr: RATE_LIMIT_STDERR }
    const client = new AbortController()
    await send("stop-stderr", client.signal)
    await started.promise
    client.abort("user pressed stop")

    expect(await recorded).toMatchObject({ status: 499, error: "request_cancelled" })
    expect(await refusals()).toEqual([])
  })

  it.each([
    { name: "before the first event", midBlock: false },
    { name: "in the middle of a block", midBlock: true },
  ])("keeps an upstream failure $name a 500", async ({ midBlock }) => {
    turn = { midBlock, failure: "scripted upstream failure" }
    const response = await send(`failure-${midBlock}`, new AbortController().signal)
    expect(await response.text()).toContain('"type":"api_error"')

    expect(await recorded).toMatchObject({ status: 500, error: "api_error" })
  })

  it("keeps a stop another request decided on out of the client's cancellations", async () => {
    await send("stop-subtree")
    await started.promise
    const cancelled = await proxy.app.fetch(new Request("http://localhost/v1/sessions/stop-subtree/cancel", { method: "POST" }))
    expect(cancelled.status).toBe(200)

    expect(await recorded).toMatchObject({ status: 500, error: "api_error" })
  })
})
