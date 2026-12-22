/**
 * `x-meridian-debug: capture` through the HTTP layer. The SDK double plays the
 * CLI's part: it reads the env Meridian gave it and posts to the recorder's
 * unix socket over TLS, as the bundled CLI does (debug-capture.test.ts runs
 * the real one). What it gets back becomes the turn the client sees.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { readFileSync, readdirSync, rmSync } from "node:fs"
import { request as httpsRequest } from "node:https"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { installModelsMock } from "./modelsMock"
import { assistantMessage, parseSSE, resolveMockSdkSessionId } from "./helpers"

const REAL_TOKEN = "sk-ant-oat01-REALprofileTOKENmustNotLeakBBBBBBBBBBBBBBBBBBBBBBBB"
let seenEnv: Record<string, string | undefined> | undefined
let refuse = false

function postToRecorder(env: Record<string, string | undefined>): Promise<string> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: "claude-opus-5-5", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hello" }] })
    const req = httpsRequest({
      socketPath: env.ANTHROPIC_UNIX_SOCKET, path: "/v1/messages?beta=true", method: "POST", servername: "api.anthropic.com",
      ca: readFileSync(env.NODE_EXTRA_CA_CERTS!), headers: {
        host: "api.anthropic.com", authorization: `Bearer ${env.CLAUDE_CODE_OAUTH_TOKEN}`, "content-type": "application/json",
      },
    }, res => {
      const chunks: Buffer[] = []
      res.on("data", chunk => chunks.push(chunk))
      res.on("end", () => {
        const delta = parseSSE(Buffer.concat(chunks).toString()).find(e => e.event === "content_block_delta")
        resolve(String((delta?.data.delta as { text?: string } | undefined)?.text ?? ""))
      })
    })
    req.on("error", reject)
    req.end(body)
  })
}

installSdkMock(() => ({
  query: (params: any) => {
    seenEnv = { ...params.options?.env }
    const sessionId = resolveMockSdkSessionId(params.options, "debug-session")
    return (async function* () {
      if (refuse) {
        yield { type: "assistant", session_id: sessionId, uuid: crypto.randomUUID(), parent_tool_use_id: null, error: "invalid_request", is_api_error_message: true,
          message: { id: "m1", type: "message", role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "Prompt is too long" }] } }
        yield { type: "result", subtype: "success", is_error: true, result: "Prompt is too long", terminal_reason: "blocking_limit", session_id: sessionId,
          usage: { input_tokens: 0, output_tokens: 0 } }
        return
      }
      const text = params.options.env?.ANTHROPIC_UNIX_SOCKET ? await postToRecorder(params.options.env) : "plain answer"
      yield { ...assistantMessage([{ type: "text", text }]), session_id: sessionId }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "debug-capture-integration.test.ts")

installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_context: unknown, run: () => unknown) => run(),
}))
installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))
installModelsMock(() => ({
  getClaudeAuthStatusAsync: async () => ({ loggedIn: true, subscriptionType: "max" }),
}))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { configPath } = await import("../configDir")

const app = () => createProxyServer({ port: 0, host: "127.0.0.1", profiles: [{ id: "work", type: "oauth-token", oauthToken: REAL_TOKEN }], defaultProfile: "work" }).app

async function send(headers: Record<string, string>, stream = false) {
  return app().fetch(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 64, stream, messages: [{ role: "user", content: "show me the request" }] }),
  }))
}

beforeEach(async () => {
  seenEnv = undefined
  refuse = false
  rmSync(configPath("debug-captures"), { recursive: true, force: true })
  await clearSessionCache()
})
afterEach(() => rmSync(configPath("debug-captures"), { recursive: true, force: true }))

describe("x-meridian-debug: capture", () => {
  it("routes the SDK to the recorder on a placeholder login and replies with the capture", async () => {
    const response = await send({ "x-meridian-debug": "capture" })
    expect(response.status).toBe(200)
    const body = await response.json() as { content: Array<{ type: string; text: string }> }
    const text = body.content.map(block => block.text).join("")
    expect(text).toStartWith("**Meridian debug capture.**")
    expect(text).toContain("- Account: `work` (oauth-token)")

    expect(seenEnv?.ANTHROPIC_UNIX_SOCKET).toBeString()
    expect(seenEnv?.CLAUDE_CODE_OAUTH_TOKEN).toStartWith("sk-ant-oat01-")
    expect(JSON.stringify(seenEnv)).not.toContain("REALprofileTOKEN")

    const [name] = readdirSync(configPath("debug-captures"))
    const file = join(configPath("debug-captures"), name!)
    expect(text).toContain(file)
    const saved = readFileSync(file, "utf8")
    expect(saved).not.toContain("REALprofileTOKEN")
    expect(saved).toContain("Bearer sk-ant-oat01-****")
  })

  it("leaves a request without the header on its normal route", async () => {
    const response = await send({})
    expect(response.status).toBe(200)
    const body = await response.json() as { content: Array<{ text: string }> }
    expect(body.content.map(block => block.text).join("")).toBe("plain answer")
    expect(seenEnv?.ANTHROPIC_UNIX_SOCKET).toBeUndefined()
    expect(seenEnv?.CLAUDE_CODE_OAUTH_TOKEN).toBe(REAL_TOKEN)
    expect(readdirSync(configPath()).includes("debug-captures")).toBe(false)
  })

  it("carries the header through the Chat Completions hop", async () => {
    const response = await app().fetch(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-meridian-debug": "capture" },
      body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "show me the request" }] }),
    }))
    expect(response.status).toBe(200)
    const body = await response.json() as { choices: Array<{ message: { content: string } }> }
    expect(body.choices[0]!.message.content).toStartWith("**Meridian debug capture.**")
    expect(seenEnv?.ANTHROPIC_UNIX_SOCKET).toBeString()
  })

  it("refuses an unknown header value", async () => {
    const response = await send({ "x-meridian-debug": "yes please" })
    expect(response.status).toBe(400)
    expect(seenEnv).toBeUndefined()
  })

  it("turns a local CLI refusal into an ordinary reply, non-streamed and streamed", async () => {
    refuse = true
    const plain = await send({ "x-meridian-debug": "capture" })
    expect(plain.status).toBe(200)
    const body = await plain.json() as { content: Array<{ text: string }>; stop_reason: string }
    expect(body.content.map(block => block.text).join("")).toContain('CLI message: "Prompt is too long"')

    const streamed = await send({ "x-meridian-debug": "capture" }, true)
    expect(streamed.status).toBe(200)
    const events = parseSSE(await streamed.text())
    const text = events.filter(e => e.event === "content_block_delta").map(e => String((e.data.delta as { text?: string }).text ?? "")).join("")
    expect(text).toContain("refused the prompt on its own")
    expect(events.some(e => e.event === "error")).toBe(false)
  })
})
