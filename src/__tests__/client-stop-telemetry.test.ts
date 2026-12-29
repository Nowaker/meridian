import { afterEach, beforeEach, expect, it, spyOn } from "bun:test"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import type { RequestMetric } from "../telemetry"

let started = Promise.withResolvers<void>()
let failDuringQuery: (() => void) | undefined
let closeQuery: (() => void) | undefined
let events: string[]
let failureMessage = "scripted upstream failure"

installSdkMock(() => ({
  query: ({ options }: { options?: { abortController?: AbortController; stderr?: (data: string) => void } }) => {
    const iterator = (async function* () {
      const signal = options?.abortController?.signal
      if (!signal) throw new Error("missing SDK abort controller")
      if (failDuringQuery) {
        failDuringQuery()
        throw new Error(failureMessage)
      }
      options.stderr?.("unclassified child stderr")
      const stopped = new Promise<never>((_resolve, reject) => {
        const stop = () => reject(new Error("Client connection prematurely closed."))
        if (signal.aborted) stop()
        else signal.addEventListener("abort", stop, { once: true })
      })
      started.resolve()
      await stopped
    })()
    return Object.assign(iterator, { close: () => closeQuery?.() })
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: { tool: () => {}, registerTool: () => ({}) } }),
  tool: () => ({}),
}), "client-stop-telemetry.test.ts")
installLoggerMock(() => ({
  claudeLog: (event: string) => events.push(event),
  withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
}))
installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { telemetryStore } = await import("../telemetry")

let proxy: ReturnType<typeof createProxyServer>
let recorded: ReturnType<typeof Promise.withResolvers<RequestMetric>>
let recordSpy: ReturnType<typeof spyOn>

beforeEach(async () => {
  started = Promise.withResolvers<void>()
  failDuringQuery = undefined
  closeQuery = undefined
  failureMessage = "scripted upstream failure"
  events = []
  await clearSessionCache()
  proxy = createProxyServer({ port: 0, host: "127.0.0.1", silent: true })
  recorded = Promise.withResolvers<RequestMetric>()
  recordSpy = spyOn(telemetryStore, "record").mockImplementation((metric: RequestMetric) => { recorded.resolve(metric) })
})

afterEach(async () => {
  await proxy.closeBackend?.()
  recordSpy.mockRestore()
})

function send(stream: boolean, signal?: AbortSignal): Promise<Response> {
  return Promise.resolve(proxy.app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-opencode-session": "stop-test" },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 128, stream, messages: [{ role: "user", content: "hello" }] }),
    signal,
  })))
}

it.each([true, false])("records a request-signal stop exactly once (stream=%s)", async stream => {
  const client = new AbortController()
  const response = send(stream, client.signal)
  await started.promise
  client.abort()
  const body = await (await response).text()
  expect(body).toContain('"type":"request_cancelled"')
  expect(body).toContain('"reason":"cancelled"')
  expect(await recorded.promise).toMatchObject({ status: 499, error: "request_cancelled" })
  expect(recordSpy).toHaveBeenCalledTimes(1)
  expect(events).not.toContain("upstream.failed")
})

it("records a cancelled response body exactly once", async () => {
  const response = await send(true)
  await started.promise
  await response.body?.cancel()
  expect(await recorded.promise).toMatchObject({ status: 499, error: "request_cancelled" })
  expect(recordSpy).toHaveBeenCalledTimes(1)
  expect(events).not.toContain("upstream.failed")
})

it("keeps a recognized upstream server error a 502 after disconnect", async () => {
  const client = new AbortController()
  failDuringQuery = () => { failureMessage = "API Error: 500 Internal Server Error" }
  closeQuery = () => client.abort()
  const response = await send(false, client.signal)
  expect(response.status).toBe(502)
  expect(await response.text()).toContain('"reason":"upstream_error"')
  expect(await recorded.promise).toMatchObject({ status: 502, error: "api_error" })
})

it.each([true, false])("keeps the SDK failure when SDK cleanup disconnects the client (stream=%s)", async stream => {
  const client = new AbortController()
  const order: string[] = []
  failDuringQuery = () => { order.push("query failed") }
  closeQuery = () => {
    order.push("SDK cleanup")
    client.abort()
  }
  const response = await send(stream, client.signal)
  const body = await response.text()
  expect(body).toContain("scripted upstream failure")
  expect(body).toContain('"reason":"unclassified"')
  expect(order).toEqual(["query failed", "SDK cleanup"])
  expect(await recorded.promise).toMatchObject({ status: 500, error: "api_error" })
  expect(recordSpy).toHaveBeenCalledTimes(1)
  expect(events).toContain("upstream.failed")
})
