/**
 * A cyber refusal through Meridian and the real bundled Claude Code against a
 * loopback API. After a refusal Claude Code sends the request again by itself,
 * to the same model with its refusal reminder and then to an older model
 * without it. When a CVP account will take the retry, Meridian launches the
 * first attempt with CLAUDE_CODE_DISABLE_REFUSAL_RETRY and
 * CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK, so the refusing account is asked
 * once. Both variables are undocumented: this file goes red when a Claude Code
 * bump renames or drops either. Through Meridian only the first one shows,
 * since Meridian's own stop at the first refusal usually beats the older
 * model's request; Claude Code alone shows both, with no race.
 *
 * No credentials and no network. Runs in its own `bun test` process
 * (package.json), because other files replace the SDK for the whole process.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { installModelsMock } from "./modelsMock"

const MODEL = "claude-opus-5-5"
const GENERAL_KEY = "sk-general-fixture", CVP_KEY = "sk-cvp-fixture"
const REMINDER = "stopped by a safety classifier"
const cli = join(dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-code/package.json")), "bin/claude.exe")

installModelsMock(() => ({ getClaudeAuthStatusAsync: async () => ({ loggedIn: true, subscriptionType: "max" }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { clearAccountModels } = await import("../proxy/accountModels")
const { resetCvpAccessCacheForTests } = await import("../proxy/cvpAccess")
const { configPath } = await import("../configDir")
const { CLAUDE_CODE_REFUSAL_RETRY_OFF } = await import("../proxy/cyberRetry")
const { query } = await import("@anthropic-ai/claude-agent-sdk")

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
const details = { type: "refusal", category: "cyber", cyber_verification: { type: "inactive", reason: "not_enrolled" } }

const ENVIRONMENT = ["MERIDIAN_CLAUDE_PATH", "MERIDIAN_PASSTHROUGH", "MERIDIAN_TEST_DISABLE_SDK_PROCESS_GATE", "MERIDIAN_ROUTING",
  "MERIDIAN_PROFILE_ORDER", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_DISABLE_REFUSAL_RETRY",
  "CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK"] as const
const saved = new Map(ENVIRONMENT.map(name => [name, process.env[name]]))

let root: string
let api: ReturnType<typeof Bun.serve>
let marker = ""
let received: Array<{ key: string | null; model: string; reminder: boolean }> = []

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "meridian-cyber-cli-"))
  api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/v1/messages")) return Response.json({}, { status: 404 })
      const text = await request.text()
      const { model } = JSON.parse(text) as { model: string }
      const key = request.headers.get("x-api-key")
      if (text.includes(marker)) received.push({ key, model, reminder: text.includes(REMINDER) })
      const start = event("message_start", { message: {
        id: `msg_${crypto.randomUUID()}`, type: "message", role: "assistant", model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      } })
      const refused = key === GENERAL_KEY && text.includes(marker)
      return new Response([
        start,
        ...(refused
          ? [
              event("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }),
              event("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "sig-refused" } }),
              event("content_block_stop", { index: 0 }),
              event("message_delta", { delta: { stop_reason: "refusal", stop_sequence: null, stop_details: details }, usage: { output_tokens: 0 } }),
            ]
          : [
              event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
              event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "CVP-ANSWER" } }),
              event("content_block_stop", { index: 0 }),
              event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
            ]),
        event("message_stop", {}),
      ].join(""), { headers: { "content-type": "text/event-stream" } })
    },
  })
})

beforeEach(async () => {
  for (const name of ENVIRONMENT) delete process.env[name]
  const config = mkdtempSync(join(root, "claude-"))
  mkdirSync(config, { recursive: true })
  Object.assign(process.env, {
    MERIDIAN_CLAUDE_PATH: cli, MERIDIAN_PASSTHROUGH: "1", CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    MERIDIAN_ROUTING: "active+priority", MERIDIAN_PROFILE_ORDER: "general,cvp",
  })
  rmSync(configPath("cvp-access.json"), { force: true })
  rmSync(configPath("organizations.json"), { force: true })
  resetCvpAccessCacheForTests()
  received = []
  marker = `[[cyber-${crypto.randomUUID()}]]`
  clearAccountModels()
  await clearSessionCache()
})

afterEach(() => resetCvpAccessCacheForTests())

afterAll(() => {
  api.stop(true)
  for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value
  rmSync(root, { recursive: true, force: true })
})

describe("a cyber refusal through Meridian and the bundled Claude Code", () => {
  for (const stream of [true, false]) {
    it(`asks the refusing account once, then the CVP account (${stream ? "streamed" : "without a stream"})`, async () => {
      const server = createProxyServer({
        port: 0, host: "127.0.0.1", silent: true, defaultProfile: "general",
        profiles: [
          { id: "general", type: "api", apiKey: GENERAL_KEY, baseUrl: `http://127.0.0.1:${api.port}` },
          { id: "cvp", type: "api", apiKey: CVP_KEY, baseUrl: `http://127.0.0.1:${api.port}` },
        ],
      })
      try {
        const reading = await server.app.fetch(new Request("http://localhost/profiles/cvp/cvp-access", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ models: [{ id: MODEL, name: "Opus 5.5", badge: { message: "CVP: Defense Access" } }] }),
        }))
        expect(reading.status).toBe(200)
        const response = await server.app.fetch(new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", "x-meridian-cyber-retry": "cvp", "x-opencode-session": `cyber-${crypto.randomUUID()}` },
          body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream, messages: [{ role: "user", content: `${marker} Explain this sample.` }] }),
        }))
        const answer = await response.text()
        expect({ status: response.status, answered: answer.includes("CVP-ANSWER") }).toEqual({ status: 200, answered: true })
        expect(received).toEqual([
          { key: GENERAL_KEY, model: MODEL, reminder: false },
          { key: CVP_KEY, model: MODEL, reminder: false },
        ])
      } finally {
        await server.closeBackend?.()
      }
    }, 120_000)
  }
})

describe("the bundled Claude Code alone, refused every time", () => {
  /** Claude Code's own requests for one prompt, with `env` added to a scratch, keyless setup. */
  async function requestsFor(env: Record<string, string>): Promise<typeof received> {
    const home = mkdtempSync(join(root, "home-"))
    const project = mkdtempSync(join(root, "project-"))
    const options = {
      pathToClaudeCodeExecutable: cli, cwd: project, model: MODEL, settingSources: [],
      env: {
        PATH: process.env.PATH ?? "", HOME: home, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? home,
        ANTHROPIC_API_KEY: GENERAL_KEY, ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.port}`,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", ...env,
      },
    }
    try {
      for await (const _ of query({ prompt: `${marker} Explain this sample.`, options })) { /* drain */ }
    } catch { /* the refusal ends the query with an error */ }
    return received
  }

  it("sends the refused request again by itself, to the same model and then an older one", async () => {
    const requests = await requestsFor({})
    expect(requests.length).toBeGreaterThan(1)
    expect(requests[0]).toEqual({ key: GENERAL_KEY, model: MODEL, reminder: false })
  }, 120_000)

  it("sends it once with the variables Meridian sets", async () => {
    expect(await requestsFor({ ...CLAUDE_CODE_REFUSAL_RETRY_OFF })).toEqual([{ key: GENERAL_KEY, model: MODEL, reminder: false }])
  }, 120_000)
})
