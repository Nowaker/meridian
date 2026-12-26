/**
 * A model released after this Meridian, through Meridian and the real bundled
 * Claude Code against a loopback API: a conversation of more than 200k tokens
 * arrives whole. Opus 5.6 broke here in December 2026, because something on
 * the way took an id it did not know for a 200k model. Subagent requests are
 * the exposed ones: they run on the plain tier, without a [1m] suffix that
 * says otherwise.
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

const NEXT_MODEL = "claude-opus-5-7"
const cli = join(dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-code/package.json")), "bin/claude.exe")

// The account's login is not under test, and asking for it would start the CLI a second time.
installModelsMock(() => ({ getClaudeAuthStatusAsync: async () => ({ loggedIn: true, subscriptionType: "max" }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { clearAccountModels } = await import("../proxy/accountModels")

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
const MESSAGES = 120
const marker = (index: number) => `[[message-${index}-of-${MESSAGES}]]`
/** About 2.5k tokens each, 300k together: over 200k by any count, well inside 1M. */
const part = (index: number) => `${marker(index)} ${"the quick brown fox jumps over the lazy dog. ".repeat(250)}`
const parts = Array.from({ length: MESSAGES }, (_, index) => part(index))

const SHAPES = {
  "OpenCode's compaction, one message holding the conversation": [{ role: "user", content: parts.join("\n") }],
  "a long subagent conversation replayed whole": parts.map((content, index) => ({ role: index % 2 === 0 ? "user" : "assistant", content }))
    .concat({ role: "user", content: "Go on." }),
}

const ENVIRONMENT = ["MERIDIAN_CLAUDE_PATH", "MERIDIAN_PASSTHROUGH", "MERIDIAN_TEST_DISABLE_SDK_PROCESS_GATE", "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_DISABLE_1M_CONTEXT", "ANTHROPIC_DEFAULT_OPUS_MODEL"] as const
const saved = new Map(ENVIRONMENT.map(name => [name, process.env[name]]))
const realFetch = globalThis.fetch

let root: string
let api: ReturnType<typeof Bun.serve>
let received: Array<{ model: string; text: string }> = []

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "meridian-next-model-"))
  api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/v1/messages")) return Response.json({}, { status: 404 })
      const text = await request.text()
      const { model } = JSON.parse(text) as { model: string }
      received.push({ model, text })
      return new Response([
        event("message_start", { message: {
          id: "msg_fixture", type: "message", role: "assistant", model, content: [],
          stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
        } }),
        event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "SUMMARY" } }),
        event("content_block_stop", { index: 0 }),
        event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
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
  })
  received = []
  clearAccountModels()
  await clearSessionCache()
})

afterEach(() => { globalThis.fetch = realFetch })

afterAll(() => {
  api.stop(true)
  for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value
  rmSync(root, { recursive: true, force: true })
})

/** Anthropic's list for this account, read the way a client makes Meridian read it. */
async function readAccountList(app: ReturnType<typeof createProxyServer>["app"]): Promise<void> {
  globalThis.fetch = Object.assign(async (...[input, init]: Parameters<typeof fetch>): Promise<Response> => {
    if (!String(input).startsWith("https://api.anthropic.com/v1/models")) return realFetch(input, init)
    return Response.json({ data: [{ type: "model", id: NEXT_MODEL, display_name: "Claude Opus 5.7", max_input_tokens: 1_000_000, max_tokens: 128_000 }], has_more: false })
  }, { preconnect: realFetch.preconnect })
  const response = await app.fetch(new Request("http://localhost/v1/models", { headers: { "x-meridian-profile": "loopback" } }))
  expect(response.headers.get("x-meridian-models-source")).toBe("account")
}

describe(`${NEXT_MODEL} through Meridian and the bundled Claude Code`, () => {
  for (const list of ["with the account's model list", "without it"] as const) for (const [shape, messages] of Object.entries(SHAPES)) {
    it(`sends every message of ${shape}, ${list}`, async () => {
      const server = createProxyServer({
        port: 0, host: "127.0.0.1", silent: true, defaultProfile: "loopback",
        profiles: [{ id: "loopback", type: "api", apiKey: "sk-fixture", baseUrl: `http://127.0.0.1:${api.port}` }],
      })
      try {
        if (list === "with the account's model list") await readAccountList(server.app)
        const response = await server.app.fetch(new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "opencode/1.19.6", "x-opencode-session": `next-${crypto.randomUUID()}`, "x-opencode-agent-mode": "subagent" },
          body: JSON.stringify({ model: NEXT_MODEL, max_tokens: 1024, stream: false, messages }),
        }))
        const answer = await response.text()
        expect({ status: response.status, answered: answer.includes("SUMMARY") }).toEqual({ status: 200, answered: true })

        const turn = received.filter(({ text }) => text.includes("[[message-") || text.includes("earlier messages"))
        expect(turn.map(({ model }) => model)).toEqual([NEXT_MODEL])
        expect(parts.flatMap((_, index) => turn[0]!.text.includes(marker(index)) ? [] : [index])).toEqual([])
        expect(turn[0]!.text).not.toContain("were omitted from this replay")
      } finally {
        await server.closeBackend?.()
      }
    }, 120_000)
  }
})
