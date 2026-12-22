/**
 * The server commits a session's tool list through `sharedToolList`, so two
 * sessions that sent the same tools hold one list between them, and a
 * session that sent different tools keeps its own. Unit tests cover the
 * helper; this pins the server's commit paths, where the per-session tool and
 * MCP caches live. A request may commit its parsed list more than once (one
 * per cache), so commits are grouped by the request's own parsed list.
 */

import { describe, it, expect, beforeEach, afterAll, spyOn } from "bun:test"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { assistantMessage, withMockSdkSessionId } from "./helpers"

installSdkMock(() => ({
  query: (params: any) => (async function* () {
    yield withMockSdkSessionId(assistantMessage([{ type: "text", text: "ok" }]), params.options)
  })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "passthrough-shared-tool-lists-http.test.ts")

installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
}))

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

const passthroughTools = await import("../proxy/passthroughTools")
const committed: Array<{ input: object[]; output: object[] }> = []
const original = passthroughTools.sharedToolList
const spy = spyOn(passthroughTools, "sharedToolList").mockImplementation(<T extends object>(tools: T[]): T[] => {
  const output = original(tools)
  committed.push({ input: tools, output })
  return output
})

const { createProxyServer, clearSessionCache } = await import("../proxy/server")

/** One entry per parsed request list, with every list its commits returned. */
function commitsByRequest() {
  const byInput = new Map<object[], Set<object[]>>()
  for (const { input, output } of committed) byInput.set(input, (byInput.get(input) ?? new Set()).add(output))
  return [...byInput].map(([input, outputs]) => ({ input, outputs: [...outputs] }))
}

function tools(description = "Read a file") {
  return ["read", "write", "bash"].map(name => ({
    name,
    description: `${description} (${name})`,
    input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  }))
}

async function post(app: any, session: string, toolList: object[]) {
  const res = await app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-opencode-session": session },
    body: JSON.stringify({
      model: "claude-sonnet-4-5",
      max_tokens: 1024,
      stream: false,
      messages: [{ role: "user", content: `hello from ${session}` }],
      tools: toolList,
    }),
  }))
  expect(res.status).toBe(200)
  await res.json()
}

describe("sessions share committed tool lists", () => {
  afterAll(() => spy.mockRestore())

  beforeEach(async () => {
    committed.length = 0
    await clearSessionCache()
  })

  it("commits identical lists from two sessions as one list", async () => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
    await post(app, "ses_list_a", tools())
    await post(app, "ses_list_b", tools())

    const requests = commitsByRequest()
    expect(requests).toHaveLength(2)
    const [first, second] = requests
    // Each request parsed its own copy; every commit of the second got the first's.
    expect(second!.input).not.toBe(first!.input)
    expect(first!.outputs).toEqual([first!.input])
    expect(second!.outputs).toEqual([first!.input])
  })

  it("keeps a session that sent different tools on its own list", async () => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
    await post(app, "ses_list_c", tools())
    await post(app, "ses_list_d", tools("Open a file"))

    const requests = commitsByRequest()
    expect(requests).toHaveLength(2)
    expect(requests[0]!.outputs).toEqual([requests[0]!.input])
    expect(requests[1]!.outputs).toEqual([requests[1]!.input])
  })
})
