/**
 * The bundled CLI refuses a prompt locally, before any API call, when it is
 * larger than the window it assumes for the model. A CLI older than the model
 * assumes 200k, and subagent requests carry no [1m] suffix to correct it, so
 * OpenCode's compaction (a subagent request holding the whole conversation)
 * failed with "Prompt is too long" on every claude-opus-5-6 session.
 *
 * Runs the real bundled CLI against a loopback API: no credentials, no network.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const cli = join(import.meta.dir, "../../node_modules/@anthropic-ai/claude-code/bin/claude.exe")
// About 350k tokens: over the 200k default, well inside 1M.
const PROMPT = "the quick brown fox jumps over the lazy dog. ".repeat(35_000)

let home: string
let server: ReturnType<typeof Bun.serve>
let received: { model: string; bytes: number }[] = []

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "meridian-cli-window-"))
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/v1/messages")) return Response.json({}, { status: 404 })
      const text = await req.text()
      const { model } = JSON.parse(text) as { model: string }
      received.push({ model, bytes: text.length })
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

afterAll(() => {
  server.stop(true)
  rmSync(home, { recursive: true, force: true })
})

describe("bundled CLI context window", () => {
  for (const model of ["claude-opus-5-5", "claude-opus-5-6"]) {
    it(`sends a prompt over 200k tokens to ${model} on the plain opus tier`, async () => {
      received = []
      const child = Bun.spawn([cli, "-p", "--model", "opus", "--output-format", "json"], {
        cwd: home,
        stdin: new Blob([PROMPT]),
        stdout: "pipe",
        stderr: "ignore",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
          ANTHROPIC_API_KEY: "sk-fixture",
          ANTHROPIC_DEFAULT_OPUS_MODEL: model,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTO_COMPACT: "1",
        },
      })
      const { result } = JSON.parse(await new Response(child.stdout).text()) as { result: string }
      await child.exited

      expect(result).toBe("SUMMARY")
      expect(received.filter(request => request.bytes > PROMPT.length)).toEqual([
        { model, bytes: expect.any(Number) },
      ])
    }, 60_000)
  }
})
